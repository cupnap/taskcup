import {isIP} from 'node:net';
import {z} from 'zod';
import type {DirectorySyncSettings} from '@taskcup/shared';
import type {Database} from '../../../core';
import {siteOutbound,type OutboundOptions} from '../../../core/outbound';
import type {DirectorySnapshot} from './index';
import {directoryAuthenticationFailed,directoryName,directoryUser,endpoint,externalId,indexDirectoryRows,invalidSnapshot,
  mapDirectoryRows,maxDirectoryPages,maxDirectoryRows,providerJson,providerValue} from './provider';

type Crowd = Extract<DirectorySyncSettings,{provider:'crowd'}>['config'];
const summary = z.object({name:externalId});
const person = summary.extend({
  key:externalId.nullish(),email:z.string(),active:z.boolean(),displayName:z.string().nullish(),
  firstName:z.string().nullish(),lastName:z.string().nullish(),'display-name':z.string().nullish(),
  'first-name':z.string().nullish(),'last-name':z.string().nullish(),
});
const crowdIdentity = (p:z.infer<typeof person>)=>p.key?'key:'+p.key:'name:'+p.name.toLowerCase();
const crowdGroup = (name:string)=>'name:'+name.toLowerCase();
const pageSize = 100;

function crowdClient(db:Database,config:Crowd,secret:string,signal?:AbortSignal) {
  const client = siteOutbound(db.pool);
  const authorization = 'Basic '+Buffer.from(config.application+':'+secret).toString('base64');
  return (path:string,query?:Record<string,string>,options?:OutboundOptions)=>client.request(
    endpoint(config.url,'rest/usermanagement/1/'+path,query),{
      ...options,signal,headers:{accept:'application/json',authorization,...options?.headers},
    });
}

type CrowdClient = ReturnType<typeof crowdClient>;

async function crowdPages(client:CrowdClient,path:string,key:'user'|'group',query:Record<string,string>) {
  const schema = z.object({[key]:z.array(summary.passthrough()).max(pageSize)});
  const seen = new Set<string>();
  const rows:z.infer<ReturnType<typeof summary.passthrough>>[] = [];
  for (let page=0;page<maxDirectoryPages;page++){
    const result = providerJson(await client(path,{...query,'max-results':String(pageSize),'start-index':String(rows.length)}));
    const entries = providerValue(schema,result)[key]!;
    for (const row of entries) {
      const id = row.name.toLowerCase();
      if (seen.has(id)) throw invalidSnapshot();
      seen.add(id);
      rows.push(row);
    }
    if (rows.length>maxDirectoryRows) throw invalidSnapshot();
    if (entries.length<pageSize) return rows;
  }
  throw invalidSnapshot();
}

async function crowdPerson(client:CrowdClient,username:string) {
  const response = await client('user',{username});
  if (response.status===404) return null;
  return providerValue(person,providerJson(response));
}

export async function readCrowdDirectory(db:Database,config:Crowd,secret:string,signal?:AbortSignal):Promise<DirectorySnapshot> {
  const client = crowdClient(db,config,secret,signal);
  const [remoteUsers,remoteGroups] = await Promise.all([
    crowdPages(client,'search','user',{'entity-type':'user',expand:'user'}),
    crowdPages(client,'search','group',{'entity-type':'group',restriction:'active = true'}),
  ]);
  const people = await mapDirectoryRows(remoteUsers,async row=>{
    const parsed = person.safeParse(row);
    const data = parsed.success?parsed.data:await crowdPerson(client,row.name);
    if (!data) throw invalidSnapshot();
    return data;
  });
  const personByName = indexDirectoryRows(people,p=>p.name.toLowerCase());
  const groupByName = indexDirectoryRows(remoteGroups,g=>g.name.toLowerCase());
  const users = people.map(row=>({
    ...directoryUser(crowdIdentity(row),row.email,
      row.displayName || row['display-name'] || [row.firstName ?? row['first-name'],row.lastName ?? row['last-name']].filter(Boolean).join(' ') ||
        row.name,row.active),
    profile:{username:row.name},
  }));
  const groups = await mapDirectoryRows(remoteGroups,async row=>{
    const params = {groupname:row.name};
    const [members,children] = await Promise.all([
      crowdPages(client,'group/user/direct','user',params),
      config.nested?crowdPages(client,'group/child-group/direct','group',params):[],
    ]);
    const mapped:DirectorySnapshot['groups'][number]['members'] = [];
    for (const item of members) {
      const account = personByName.get(item.name.toLowerCase());
      if (!account) throw invalidSnapshot();
      mapped.push({externalId:crowdIdentity(account),type:'User'});
    }
    for (const item of children) {
      const group = groupByName.get(item.name.toLowerCase());
      if (group) mapped.push({externalId:crowdGroup(group.name),type:'Group'});
    }
    return {externalId:crowdGroup(row.name),name:providerValue(directoryName,row.name),members:mapped};
  });
  return {users,groups};
}

export async function authenticateCrowd(db:Database,config:Crowd,secret:string,username:string,password:string,signal?:AbortSignal) {
  const client = crowdClient(db,config,secret,signal);
  const response = await client('authentication',{username},{method:'POST',
    headers:{'content-type':'application/json'},body:JSON.stringify({value:password})});
  if (response.status===400 || response.status===404) return null;
  if (response.status!==200) throw directoryAuthenticationFailed();
  const validated = providerValue(summary,providerJson(response));
  const account = await crowdPerson(client,validated.name);
  return account?.active?crowdIdentity(account):null;
}

export async function validateCrowdToken(db:Database,config:Crowd,secret:string,token:string,remoteAddress:string,signal?:AbortSignal) {
  try { token = decodeURIComponent(token); }
  catch { return null; }
  if (!/^[A-Za-z0-9._~+\/=-]{8,1024}$/.test(token) || !isIP(remoteAddress)) return null;
  const client = crowdClient(db,config,secret,signal);
  const response = await client('session/'+encodeURIComponent(token),{expand:'user'},{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({validationFactors:[{name:'remote_address',value:remoteAddress}]})});
  if ([400,404].includes(response.status)) return null;
  if (response.status!==201 && response.status!==200) throw directoryAuthenticationFailed();
  const {user} = providerValue(z.object({user:summary}),providerJson({...response,status:200}));
  const account = await crowdPerson(client,user.name);
  return account?.active?crowdIdentity(account):null;
}
