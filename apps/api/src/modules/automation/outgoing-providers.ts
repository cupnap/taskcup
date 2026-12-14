import {createHash,createHmac} from 'node:crypto';
import type {OutboundClient,OutboundResponse} from '../../core/outbound';
import {ApiError} from '../../core';
import {type Config,type OutgoingAction,ordinaryHeaders,checkedUrl,readAwsCredentials,requestSecretHeaderAllowed} from './outgoing-config';
import type {OutgoingCredential} from './outgoing-credentials';
import {automationChainHeader} from './webhook-chain';

export type DeliveryCode='AUTOMATION_DELIVERY_REJECTED'|'AUTOMATION_DELIVERY_UNAVAILABLE'|
  'AUTOMATION_DELIVERY_UNCERTAIN'|'AUTOMATION_DELIVERY_CANCELED';
export class DeliveryFailure extends Error {
  constructor(readonly code:DeliveryCode,readonly retryAfter?:number) {super(code);}
}
export const rejected=()=>new DeliveryFailure('AUTOMATION_DELIVERY_REJECTED');
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const hmac=(key:Buffer|string,value:string)=>createHmac('sha256',key).update(value).digest();

export function signSns(conf:Config<'automation.sns'>,credential:string,id:string,now=new Date()) {
  const aws=readAwsCredentials(credential);
  const {region,target,message,groupId}=conf;
  const endpoint=new URL('https://sns.'+region+'.amazonaws.com/');
  const form=new URLSearchParams({Action:'Publish',Version:'2010-03-31',Message:message});
  if (target.startsWith('+')) form.set('PhoneNumber',target);
  else {
    if (target.split(':')[3]!==region) throw rejected();
    form.set('TopicArn',target);
    if (target.endsWith('.fifo')) {
      form.set('MessageGroupId',groupId??'taskcup');
      form.set('MessageDeduplicationId',id);
    } else if (groupId) form.set('MessageGroupId',groupId);
  }
  const body=form.toString();
  const timestamp=now.toISOString().replace(/[-:]|\.\d{3}/g,'');
  const date=timestamp.slice(0,8);
  const scope=[date,region,'sns','aws4_request'].join('/');
  const headers:Record<string,string>={
    'content-type':'application/x-www-form-urlencoded; charset=utf-8',
    'x-amz-content-sha256':hash(body),'x-amz-date':timestamp,
  };
  if (aws.sessionToken) headers['x-amz-security-token']=aws.sessionToken;
  const canonical={...headers,host:endpoint.host};
  const names=Object.keys(canonical).sort();
  const signedHeaders=names.join(';');
  const canonicalHeader=names.map(name=>name+':'+(canonical as Record<string,string>)[name]!.trim().replace(/\s+/g,' ')+'\n').join('');
  const canonicalRequest=['POST','/','',canonicalHeader,signedHeaders,hash(body)].join('\n');
  const authValue=['AWS4-HMAC-SHA256',timestamp,scope,hash(canonicalRequest)].join('\n');
  const key=[date,region,'sns','aws4_request']
    .reduce<Buffer|string>((derived,field)=>hmac(derived,field),'AWS4'+aws.secretAccessKey);
  headers.authorization='AWS4-HMAC-SHA256 Credential='+aws.accessKeyId+'/'+scope+', SignedHeaders='+signedHeaders+
    ', Signature='+hmac(key,authValue).toString('hex');
  return {url:endpoint.href,headers,body};
}

function delay(status:number,header:string|string[]|undefined) {
  const value=typeof header==='string'?( /^\d{1,8}$/.test(header)?Number(header):(Date.parse(header)-Date.now())/1000):NaN;
  return Number.isFinite(value)?Math.min(60,Math.max(1,Math.ceil(value))):status===429?2:5;
}

function bodyJson(response:OutboundResponse):unknown {
  try {return JSON.parse(response.body.toString('utf8')) as unknown;}
  catch {throw rejected();}
}

const maskedNames=/^(?:authorization|cookie|set-cookie|password|secret|token|access[-_]?token|refresh[-_]?token|api[-_]?key|signature)$/i;
function safeResponseBody(body:unknown,depth=0):unknown {
  if (depth>=12) return null;
  if (typeof body==='string') return body.replace(/[\0\p{Cs}]/gu,'');
  if (Array.isArray(body)) return body.slice(0,100).map(value=>safeResponseBody(value,depth+1));
  if (body && typeof body==='object')
    return Object.fromEntries(Object.entries(body).slice(0,100).filter(([key])=>!maskedNames.test(key) &&
      !['__proto__','constructor','prototype'].includes(key)).map(([key,value])=>[key,safeResponseBody(value,depth+1)]));
  return body;
}
function webBody(response:OutboundResponse) {
  if (response.body.length>=32768) return null;
  const value=response.body.toString('utf8').replace(/\0/g,'');
  const contentType=response.headers['content-type'];
  if (typeof contentType==='string' && /(?:\/|\+)json\b/i.test(contentType)) {
    try {return safeResponseBody(JSON.parse(value) as unknown);} catch {return null;}
  }
  return value;
}

type HttpAction=Exclude<OutgoingAction,{name:'automation.email'|'automation.create-branch'}>;
export const replaySafeRequest=(config:Config<'automation.request'>)=>
  config.method==='GET' || config.method==='HEAD' || config.idempotent==='true';

export async function performHttp(client:Pick<OutboundClient,'request'>,action:HttpAction,id:string,
  credential:OutgoingCredential|null,signal:AbortSignal,chainProof?:string) {
  let url:string,body:string|undefined,method:'GET'|'HEAD'|'POST'|'PUT'|'PATCH'|'DELETE'='POST';
  let headers:Record<string,string>={};
  let repeatable=false;
  switch(action.name) {
    case 'automation.request': {
      const config=action.config;
      ({method,body}=config);
      url=checkedUrl(config.url,!!credential).href;
      headers=ordinaryHeaders(config.headers);
      if (credential) {
        const name=credential.header??'authorization';
        if (!requestSecretHeaderAllowed(name)) throw rejected();
        headers[name]=credential.secret;
      }
      if (chainProof) headers[automationChainHeader]=chainProof;
      repeatable=replaySafeRequest(config);
      break;
    }
    case 'automation.sms': {
      if (!credential) throw rejected();
      const {accountSid,to,from,message}=action.config;
      url='https://api.twilio.com/2010-04-01/Accounts/'+accountSid+'/Messages.json';
      headers={'content-type':'application/x-www-form-urlencoded',
        authorization:'Basic '+Buffer.from(accountSid+':'+credential.secret).toString('base64')};
      body=new URLSearchParams({To:to,Body:message,[from.startsWith('MG')?'MessagingServiceSid':'From']:from}).toString();
      break;
    }
    case 'automation.sns': {
      if (!credential) throw rejected();
      ({url,headers,body}=signSns(action.config,credential.secret,id));
      repeatable=action.config.target.endsWith('.fifo');
      break;
    }
    case 'automation.confluence': {
      if (!credential) throw rejected();
      const config=action.config;
      const base=checkedUrl(config.url,true);
      if (base.search) throw rejected();
      const prefix=base.pathname.replace(/\/+$/,'');
      const cloud=config.deployment==='cloud';
      base.pathname=cloud ? (prefix.endsWith('/wiki')?prefix:prefix+'/wiki')+'/api/v2/pages' : prefix+'/rest/api/content';
      url=base.href;
      const authorization=/^(?:Bearer|Basic) /i.test(credential.secret)?credential.secret:'Bearer '+credential.secret;
      headers={'content-type':'application/json',accept:'application/json',authorization};
      const storage={representation:'storage',value:config.body};
      body=JSON.stringify(cloud ? {spaceId:config.spaceId,status:'current',title:config.title,parentId:config.parentId,body:storage} :
        {type:'page',status:'current',title:config.title,space:{key:config.spaceId},
          ancestors:config.parentId?[{id:config.parentId}]:undefined,body:{storage}});
      break;
    }
  }

  let response:OutboundResponse;
  try {
    // The ID is stable across attempts. A server that implements idempotency can safely opt in to retry.
    response=await client.request(url,{
      method,headers:{...headers,...(action.name==='automation.sns'?{}:{'idempotency-key':id})},
      body,signal,captureBytes:32768,maxRedirects:0,
    });
  } catch(error) {
    if (error instanceof ApiError && error.getStatus()<500) throw rejected();
    const connectionTimedOut=error instanceof ApiError &&
      (error.getResponse() as {error:{code:string}}).error.code==='OUTBOUND_CONNECT_TIMEOUT';
    if (repeatable || connectionTimedOut) throw new DeliveryFailure('AUTOMATION_DELIVERY_UNAVAILABLE',5);
    throw new DeliveryFailure('AUTOMATION_DELIVERY_UNCERTAIN');
  }

  if (response.status===429 || (repeatable && response.status>=500))
    throw new DeliveryFailure('AUTOMATION_DELIVERY_UNAVAILABLE',delay(response.status,response.headers['retry-after']));
  if (response.status>=500) throw new DeliveryFailure('AUTOMATION_DELIVERY_UNCERTAIN');
  // A request can branch on response codes. A redirect is observed as a status and is never followed.
  if (action.name==='automation.request') {
    if (action.config.waitForResponse==='false') {
      if (response.status>=400) throw rejected();
      return {};
    }
    const status=response.status;
    const contentType=response.headers['content-type'];
    return {webResponse:credential ? {status} : {status,body:webBody(response),
      headers:typeof contentType==='string' && /^[a-zA-Z0-9.+/-]+(?:;\s*charset=[a-zA-Z0-9_-]+)?$/.test(contentType)
        ? {contentType} : {}}};
  }
  if (response.status<200 || response.status>=300) throw rejected();
  if (action.name==='automation.confluence') {
    const page=bodyJson(response) as {id?:unknown}|null;
    if (typeof page?.id!=='string' || !/^\d{1,40}$/.test(page.id)) throw rejected();
    return {createdPage:{id:page.id}};
  }
  return {};
}
