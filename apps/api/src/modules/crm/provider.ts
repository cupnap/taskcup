import type {IncomingHttpHeaders} from 'node:http';
import {z} from 'zod';
import {taskcupNumber,type CrmCredential,type CrmProvider} from '@taskcup/shared';
import {ApiError} from '../../core';
import type {OutboundClient,OutboundOptions} from '../../core/outbound';
import {RetryLater} from '../ecosystem-jobs';

const salesforceApi='/services/data/v61.0';
const positiveId=z.string().regex(/^[1-9]\d{0,18}$/);
const oauthResponse=z.object({access_token:z.string().min(1).max(8192).regex(/^[\x21-\x7e]+$/)});
const hubSpotOAuthResponse=oauthResponse.extend({
  hub_id:taskcupNumber().int().positive().safe(),
  refresh_token:z.string().min(1).max(4096).regex(/^[\x21-\x7e]+$/).optional(),
});
const text=z.string().nullish();
const marker=(id:string)=>'[Taskcup delivery '+id+']';
const cursor=z.string().min(1).max(500);
const salesforceCommentPage=z.object({records:z.array(z.object({CommentBody:z.string()})),
  done:z.boolean(),nextRecordsUrl:z.string().regex(/^\/services\/data\/v61\.0\/query\/[a-zA-Z0-9_-]+$/).optional()});
const hubspotTicket='/crm/v3/objects/tickets/';
const hubspotNote='/crm/v3/objects/notes';
const salesforceIdAlphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZ012345';

export const providerName={salesforce:'Salesforce',zendesk:'Zendesk',hubspot:'HubSpot',servicenow:'ServiceNow'};

function salesforceId(value:string) {
  if (!/^500[a-zA-Z0-9]{12}(?:[a-zA-Z0-9]{3})?$/.test(value)) return;
  const letters=Array.from(value.slice(0,15));
  if (value.length===18) {
    // Case-insensitive exports can change the spelling of an 18-character ID.
    const suffix=value.slice(15).toUpperCase();
    const mask=Array.from(suffix,character=>salesforceIdAlphabet.indexOf(character));
    if (mask.some(bits=>bits<0)) return;
    for (const [index,character] of letters.entries()) {
      const uppercase=mask[Math.floor(index/5)]!&(1<<(index%5));
      if (uppercase&&/\d/.test(character)) return;
      letters[index]=uppercase?character.toUpperCase():character.toLowerCase();
    }
    return letters.join('')+suffix;
  }
  const canonical=letters.join('');
  const suffix=canonical.match(/.{5}/g)!.map(group=>salesforceIdAlphabet[Array.from(group).reduce(
    (bits,letter,index)=>/[A-Z]/.test(letter)?bits|(1<<index):bits,0)]).join('');
  return canonical+suffix;
}

export function recordIdFor(provider:CrmProvider,value:string) {
  if (provider==='salesforce') {
    const canonical=salesforceId(value);
    if (canonical) return canonical;
  }
  if (provider==='servicenow' && /^[a-f0-9]{32}$/i.test(value)) return value.toLowerCase();
  if (provider==='hubspot' && positiveId.safeParse(value).success) return value;
  if (provider==='zendesk' && positiveId.safeParse(value).success && Number.isSafeInteger(Number(value))) return value;
  throw new ApiError(400,'INVALID_INPUT','Enter a valid record identifier for this provider');
}

export function recordUrl(provider:CrmProvider,baseUrl:string,portalId:string|null,id:string) {
  switch(provider) {
    case 'salesforce': return baseUrl+'/lightning/r/Case/'+id+'/view';
    case 'zendesk': return baseUrl+'/agent/tickets/'+id;
    case 'hubspot': return 'https://app.hubspot.com/contacts/'+portalId+'/record/0-5/'+id;
    case 'servicenow': return baseUrl+'/incident.do?sys_id='+id;
  }
}

type RemoteFailureCode='source-missing'|'access-revoked'|'record-forbidden'|'failed';
export class CrmProviderFailure extends Error {
  constructor(readonly outcome:RemoteFailureCode) {super('CRM request rejected');}
}
type Reply={status:number;headers:IncomingHttpHeaders;body:Buffer};

function retryAfter(headers:IncomingHttpHeaders) {
  const value=headers['retry-after'];
  if (typeof value!=='string') return;
  const seconds=/^\d{1,6}$/.test(value.trim())?Number(value.trim()):(Date.parse(value)-Date.now())/1000;
  if (!Number.isFinite(seconds)) return;
  return new Date(Date.now()+Math.min(Math.max(seconds,0),86_400)*1000);
}

const quotaCodes=/\b(?:REQUEST_LIMIT_EXCEEDED|TooManyRequests|RATE_LIMIT|rate[_ -]?limit)/i;
const revokedGrants=new Set(['invalid_grant','invalid_client','unauthorized_client']);

function checkResponse({status,headers,body}:Reply) {
  if (status>=200&&status<300) return;
  if (status===404) throw new CrmProviderFailure('source-missing');
  if (status===401) throw new CrmProviderFailure('access-revoked');
  // A 403 denies one record or reports an exhausted daily quota; neither revokes the connection.
  if (status===403) {
    if (quotaCodes.test(body.subarray(0,4096).toString('utf8'))) throw new RetryLater('crm-rate-limited',retryAfter(headers));
    throw new CrmProviderFailure('record-forbidden');
  }
  if (status===429) throw new RetryLater('crm-rate-limited',retryAfter(headers));
  if (status===408||status===409||status===425||status>=500) throw new RetryLater('crm-unavailable',retryAfter(headers));
  throw new CrmProviderFailure('failed');
}

// RFC 6749 section 5.2: a revoked or replaced grant or client answers 400 (or 401 for client authentication).
function checkTokenResponse(reply:Reply) {
  if ((reply.status===400||reply.status===401) && reply.body.length) {
    let code:unknown;
    try {code=(JSON.parse(reply.body.subarray(0,8192).toString('utf8')) as {error?:unknown}).error;} catch {/* Fall back to the status. */}
    if (typeof code==='string' && revokedGrants.has(code)) throw new CrmProviderFailure('access-revoked');
  }
  checkResponse(reply);
}

function checked<T>(schema:z.ZodType<T>,body:unknown) {
  const parsed=schema.safeParse(body);
  if (!parsed.success) throw new CrmProviderFailure('failed');
  return parsed.data;
}

function parseJson(body:Buffer):unknown {
  try {return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(body));}
  catch {throw new CrmProviderFailure('failed');}
}

function plainText(value:string|null|undefined,max:number) {
  return (value??'').trim().replace(/[\0\p{Cs}]/gu,'').slice(0,max).replace(/[\p{Cs}]$/u,'');
}

const oauthPath={
  salesforce:'/services/oauth2/token',zendesk:'/oauth/tokens',hubspot:'/oauth/2026-03/token',servicenow:'/oauth_token.do',
};
const escapeHtml=(value:string)=>value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('\n','<br>');

function splitComment(value:string,maxBytes:number,escape:(part:string)=>string) {
  if (Buffer.byteLength(escape(value))<=maxBytes) return [value];
  const parts:string[]=[];
  let part='',bytes=0;
  for (const character of value) {
    const length=Buffer.byteLength(escape(character));
    if (bytes+length>maxBytes) {
      parts.push(part);
      part='';
      bytes=0;
    }
    part+=character;
    bytes+=length;
  }
  return [...parts,part];
}

export class CrmApi {
  private auth?:string;

  constructor(private readonly outbound:OutboundClient, private readonly provider:CrmProvider,
    private readonly baseUrl:string,private readonly credential:CrmCredential,
    private readonly assertCurrent:()=>Promise<void>,private readonly signal:AbortSignal,
    private readonly hubSpotGrant?:{accountId:string;saveRefreshToken:(token:string)=>Promise<void>}) {}

  private async request(path:string,options:OutboundOptions={},check:(reply:Reply)=>void=checkResponse) {
    this.signal.throwIfAborted();
    await this.assertCurrent();
    const response=await this.outbound.request(this.baseUrl+path,{...options,signal:this.signal,maxRedirects:0});
    check(response);
    return response.body;
  }

  private async authorization() {
    if (this.auth) return this.auth;
    const data=this.credential;
    if (data.kind==='token') return this.auth='Bearer '+data.token;
    if (data.kind==='zendesk-token')
      return this.auth='Basic '+Buffer.from(data.email+'/token:'+data.token).toString('base64');
    const params={grant_type:data.refreshToken?'refresh_token':'client_credentials',client_id:data.clientId,client_secret:data.clientSecret,
      ...(data.refreshToken&&{refresh_token:data.refreshToken})};
    const zendesk=this.provider==='zendesk';
    const body=await this.request(oauthPath[this.provider],{method:'POST',headers:{
      'content-type':zendesk?'application/json':'application/x-www-form-urlencoded',
    },body:zendesk?JSON.stringify({...params,scope:'tickets:read tickets:write'}):new URLSearchParams(params).toString()},checkTokenResponse);
    const response=parseJson(body);
    if (this.hubSpotGrant) {
      const grant=checked(hubSpotOAuthResponse,response);
      if (String(grant.hub_id)!==this.hubSpotGrant.accountId) throw new CrmProviderFailure('access-revoked');
      if (grant.refresh_token&&grant.refresh_token!==data.refreshToken) await this.hubSpotGrant.saveRefreshToken(grant.refresh_token);
    }
    this.auth='Bearer '+checked(oauthResponse,response).access_token;
    return this.auth;
  }

  private async call(path:string,method:OutboundOptions['method']='GET',body?:object) {
    return this.request(path,{method,headers:{authorization:await this.authorization(),accept:'application/json',
      ...(body&&{'content-type':'application/json'})},...(body&&{body:JSON.stringify(body)})});
  }

  private async get(path:string) {return parseJson(await this.call(path));}

  async read(id:string) {
    let record:{id:string;title?:string|null;description?:string|null};
    switch(this.provider) {
      case 'salesforce': {
        const row=checked(z.object({Id:z.string(),Subject:text,Description:text}),
          await this.get(salesforceApi+'/sobjects/Case/'+id+'?fields=Id%2CSubject%2CDescription'));
        record={id:row.Id,title:row.Subject,description:row.Description};
        break;
      }
      case 'zendesk': {
        const {ticket:row}=checked(z.object({ticket:z.object({id:taskcupNumber().int().safe(),subject:text,description:text})}),
          await this.get('/api/v2/tickets/'+id+'.json'));
        record={id:String(row.id),title:row.subject,description:row.description};
        break;
      }
      case 'hubspot': {
        const row=checked(z.object({id:positiveId,properties:z.object({subject:text,content:text}),archived:z.boolean()}),
          await this.get(hubspotTicket+id+'?properties=subject%2Ccontent'));
        if (row.archived) throw new CrmProviderFailure('source-missing');
        record={id:row.id,title:row.properties.subject,description:row.properties.content};
        break;
      }
      case 'servicenow': {
        const {result:row}=checked(z.object({result:z.object({sys_id:z.string(),short_description:text,description:text})}),
          await this.get(this.incident(id)+'?sysparm_fields=sys_id%2Cshort_description%2Cdescription'));
        record={id:row.sys_id,title:row.short_description,description:row.description};
        break;
      }
    }
    if (recordIdFor(this.provider,record.id)!==id) throw new CrmProviderFailure('source-missing');
    return {title:plainText(record.title,255)||providerName[this.provider]+' '+id,description:plainText(record.description,20_000)};
  }

  status(id:string,value:string) {
    switch(this.provider) {
      case 'salesforce':return this.call(salesforceApi+'/sobjects/Case/'+id,'PATCH',{Status:value});
      case 'zendesk':return this.call('/api/v2/tickets/'+id+'.json','PUT',{ticket:{status:value}});
      case 'hubspot':return this.call(hubspotTicket+id,'PATCH',{properties:{hs_pipeline_stage:value}});
      case 'servicenow':return this.call(this.incident(id),'PATCH',{state:value});
    }
  }

  async comment(id:string,value:string,requestId:string,retry:boolean) {
    const journal=this.provider==='salesforce'||this.provider==='servicenow';
    const escape=this.provider==='hubspot'?escapeHtml:(part:string)=>part;
    const parts=splitComment(value,journal?3900:64_000,escape);
    for (const [index,part] of parts.entries()) {
      const key=parts.length===1?requestId:requestId+'/'+(index+1);
      const tag=marker(key);
      if (retry&&await this.hasComment(id,tag)) continue;
      await this.addComment(id,part+'\n\n'+tag);
    }
  }

  private addComment(id:string,content:string) {
    switch(this.provider) {
      case 'salesforce':
        return this.call(salesforceApi+'/sobjects/CaseComment','POST',{
          ParentId:id,CommentBody:content,IsPublished:false,
        });
      case 'zendesk':
        return this.call('/api/v2/tickets/'+id+'.json','PUT',{ticket:{comment:{body:content.replaceAll('{{','\\{{'),public:false}}});
      case 'hubspot':
        return this.call(hubspotNote,'POST',{properties:{hs_timestamp:new Date().toISOString(),hs_note_body:escapeHtml(content)},
          associations:[{to:{id},types:[{associationCategory:'HUBSPOT_DEFINED',associationTypeId:228}]}]});
      case 'servicenow':
        return this.call(this.incident(id),'PATCH',{work_notes:content});
    }
  }

  private incident(id:string) {return '/api/now/table/incident/'+id;}

  private async hasComment(id:string,tag:string) {
    switch(this.provider) {
      case 'salesforce':return this.salesforceComment(id,tag);
      case 'zendesk':return this.zendeskComment(id,tag);
      case 'hubspot':return this.hubspotComment(id,tag);
      case 'servicenow': {
        const query=new URLSearchParams({
          sysparm_query:'element_id='+id+'^element=work_notes^valueLIKE'+tag,sysparm_fields:'value',sysparm_limit:'1',
        });
        const {result}=checked(z.object({result:z.array(z.object({value:z.string()}))}),
          await this.get('/api/now/table/sys_journal_field?'+query));
        return result.some(row=>row.value.includes(tag));
      }
    }
  }

  private async salesforceComment(id:string,tag:string) {
    const query=new URLSearchParams({q:`SELECT CommentBody FROM CaseComment WHERE ParentId = '${id}' ORDER BY CreatedDate DESC`});
    let next:string|undefined=salesforceApi+'/query?'+query;
    while(next) {
      const page:z.infer<typeof salesforceCommentPage>=checked(salesforceCommentPage,await this.get(next));
      if (page.records.some(({CommentBody})=>CommentBody.includes(tag))) return true;
      if (page.done) return false;
      next=page.nextRecordsUrl;
    }
    throw new CrmProviderFailure('failed');
  }

  private async zendeskComment(id:string,tag:string) {
    let after:string|undefined;
    do {
      const query=new URLSearchParams({'page[size]':'50',sort:'-created_at',...(after&&{'page[after]':after})});
      const page=checked(z.object({comments:z.array(z.object({plain_body:text,body:text})),
        meta:z.object({has_more:z.boolean(),after_cursor:cursor.nullish()})}),
      await this.get('/api/v2/tickets/'+id+'/comments.json?'+query));
      if (page.comments.some(comment=>(comment.plain_body??comment.body)?.includes(tag))) return true;
      if (!page.meta.has_more) return false;
      after=page.meta.after_cursor??undefined;
    } while(after);
    throw new CrmProviderFailure('failed');
  }

  private async hubspotComment(id:string,tag:string) {
    let after:string|undefined;
    do {
      const query=new URLSearchParams({limit:'100',...(after&&{after})});
      const page=checked(z.object({results:z.array(z.object({id:positiveId})).max(100),
        paging:z.object({next:z.object({after:cursor}).optional()}).optional()}),
      await this.get(hubspotTicket+id+'/associations/notes?'+query));
      if (page.results.length) {
        const notes=checked(z.object({results:z.array(z.object({properties:z.object({hs_note_body:text})}))}),
          parseJson(await this.call(hubspotNote+'/batch/read','POST',{properties:['hs_note_body'],inputs:page.results})));
        if (notes.results.some(note=>note.properties.hs_note_body?.includes(tag))) return true;
      }
      after=page.paging?.next?.after;
    } while(after);
    return false;
  }
}
