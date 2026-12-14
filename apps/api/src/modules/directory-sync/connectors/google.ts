import {createPrivateKey,sign} from 'node:crypto';
import {z} from 'zod';
import type {Database} from '../../../core';
import {siteOutbound,type OutboundClient} from '../../../core/outbound';
import type {DirectorySyncSettings} from '@taskcup/shared';
import type {DirectorySnapshot} from './index';
import {
  directoryAuthenticationFailed,directoryName,directoryUser,endpoint,externalId,invalidSnapshot,mapDirectoryRows,
  maxDirectoryPages,maxDirectoryRows,providerJson,providerValue,
} from './provider';

type Google = Extract<DirectorySyncSettings,{provider:'google'}>['config'];
const scopes = ['user.readonly','group.readonly','group.member.readonly']
  .map(scope=>'https://www.googleapis.com/auth/admin.directory.'+scope).join(' ');
const googleId = externalId.refine(value=>/^[A-Za-z0-9_-]+$/.test(value));
const user = z.object({
  id:googleId,primaryEmail:z.string(),suspended:z.boolean().optional(),archived:z.boolean().optional(),
  name:z.object({fullName:z.string().nullish(),givenName:z.string().nullish(),familyName:z.string().nullish()}).nullish(),
});
const group = z.object({id:googleId,name:z.string().nullish(),email:z.string()});
const member = z.object({id:googleId.optional(),type:z.enum(['USER','GROUP','CUSTOMER','EXTERNAL'])});
const credential = z.object({
  access_token:z.string().min(1).max(8192).regex(/^[a-zA-Z0-9._~+\/-]+={0,2}$/),
  token_type:z.string().refine(value=>value.toLowerCase()==='bearer'),
});

function base64Json(value:unknown) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

async function googleToken(client:OutboundClient,config:Google,secret:string,signal?:AbortSignal) {
  let assertion:string;
  const audience = new URL(config.tokenUrl);
  if (audience.protocol!=='https:' || audience.username || audience.password) throw directoryAuthenticationFailed();
  try {
    const key = createPrivateKey(secret);
    if (key.asymmetricKeyType!=='rsa' || (key.asymmetricKeyDetails?.modulusLength??0)<2048) throw directoryAuthenticationFailed();
    const now = Math.floor(Date.now()/1000);
    const payload = base64Json({iss:config.clientEmail,sub:config.delegatedAdmin,aud:audience.toString(),
      scope:scopes,iat:now,exp:now+300});
    const signingInput = base64Json({alg:'RS256',typ:'JWT'})+'.'+payload;
    assertion = signingInput+'.'+sign('RSA-SHA256',Buffer.from(signingInput),key).toString('base64url');
  } catch { throw directoryAuthenticationFailed(); }
  const response = await client.request(audience.toString(),{method:'POST',signal,
    headers:{'content-type':'application/x-www-form-urlencoded',accept:'application/json'},
    body:new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer',assertion}).toString()});
  if (response.status!==200) throw directoryAuthenticationFailed();
  return providerValue(credential,providerJson(response)).access_token;
}

async function googlePages<S extends z.ZodTypeAny>(
  client:OutboundClient,config:Google,token:string,key:'users'|'groups'|'members',path:string,schema:S,
  query:Record<string,string>,signal?:AbortSignal,
) {
  const pageSchema = z.object({kind:z.literal('admin#directory#'+key),
    nextPageToken:z.string().min(1).max(2048).optional()}).passthrough();
  const entriesSchema = z.array(schema).optional();
  const rows:z.output<S>[]=[];
  const seen = new Set<string>();
  let pageToken:string|undefined;
  do {
    if (pageToken && (seen.has(pageToken) || seen.size>=maxDirectoryPages)) throw invalidSnapshot();
    if (pageToken) seen.add(pageToken);
    const data = providerValue(pageSchema,providerJson(await client.request(endpoint(config.apiUrl,'admin/directory/v1/'+path,
      {...query,...(pageToken?{pageToken}:{})}),{signal,headers:{authorization:'Bearer '+token,accept:'application/json'}})));
    const entries = providerValue(entriesSchema,data[key]);
    if (data.nextPageToken && !entries?.length) throw invalidSnapshot();
    rows.push(...(entries??[]));
    if (rows.length>maxDirectoryRows) throw invalidSnapshot();
    pageToken = data.nextPageToken;
  } while (pageToken);
  return rows;
}

export async function readGoogleDirectory(db:Database,config:Google,secret:string,signal?:AbortSignal):Promise<DirectorySnapshot> {
  const client = siteOutbound(db.pool);
  const token = await googleToken(client,config,secret,signal);
  const [remoteUsers,remoteGroups] = await Promise.all([
    googlePages(client,config,token,'users','users',user,
      {customer:config.customer,maxResults:'100',projection:'basic'},signal),
    googlePages(client,config,token,'groups','groups',group,{customer:config.customer,maxResults:'100'},signal),
  ]);
  const users = remoteUsers.map(row=>directoryUser(row.id,row.primaryEmail,
    row.name?.fullName || [row.name?.givenName,row.name?.familyName].filter(Boolean).join(' '), !row.suspended && !row.archived));
  const userIds = new Set(users.map(row=>row.externalId));
  const groupIds = new Set(remoteGroups.map(row=>row.id));
  const groupNames = new Map<string,number>();
  for (const row of remoteGroups) {
    const name = row.name?.trim() || row.email;
    groupNames.set(name,(groupNames.get(name)??0)+1);
  }
  const groups = await mapDirectoryRows(remoteGroups,async row=>{
    const rows = await googlePages(client,config,token,'members','groups/'+encodeURIComponent(row.id)+'/members',
      member,{maxResults:'100',includeDerivedMembership:'false'},signal);
    const members:DirectorySnapshot['groups'][number]['members'] = [];
    for (const item of rows) {
      if (!item.id) continue;
      if (item.type==='USER' && userIds.has(item.id)) members.push({externalId:item.id,type:'User'});
      if (item.type==='GROUP' && groupIds.has(item.id)) members.push({externalId:item.id,type:'Group'});
    }
    const name = row.name?.trim() || row.email;
    return {externalId:row.id,name:providerValue(directoryName,groupNames.get(name)===1?name:row.email),members};
  });
  return {users,groups};
}
