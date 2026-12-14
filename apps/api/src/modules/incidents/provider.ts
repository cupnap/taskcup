import {createHash,createHmac,timingSafeEqual} from 'node:crypto';
import {taskcupPipeline, taskcupUnion,taskcupNumber,offsetDateTimeCheck,incidentStateSchema,type IncidentProvider} from '@taskcup/shared';
import type {Request} from 'express';
import {z} from 'zod';
import {ApiError,parse} from '../../core';

const externalId=taskcupUnion([
  z.string().regex(/^[a-zA-Z0-9._:/-]{1,200}$/),
  taskcupPipeline(taskcupNumber().int().nonnegative().max(Number.MAX_SAFE_INTEGER).transform(String)),
]);
const title=taskcupPipeline(taskcupPipeline(z.string().max(20_000).transform(value=>value.replace(/[\u0000-\u001f\u007f]/g,' ').trim().slice(0,255))).pipe(z.string().min(1)));
const url=z.string().max(2048).nullish();
const timestamp=z.string().check(offsetDateTimeCheck).max(64);
const epoch=taskcupPipeline(taskcupUnion([taskcupNumber().int(),taskcupPipeline(z.string().regex(/^\d{10,13}$/).transform(Number))]).pipe(taskcupNumber().min(0).max(8_640_000_000_000_000)));
const action=z.string().min(1).max(100);
const hex=/^[a-f0-9]{64}$/i;
const sentryId=taskcupPipeline(externalId.pipe(z.string().regex(/^\d{1,30}$/)));
const occurrences=taskcupPipeline(taskcupUnion([taskcupNumber(),taskcupPipeline(z.string().regex(/^\d{1,10}$/).transform(Number))]).pipe(taskcupNumber().int().min(0).max(1_000_000_000)));
const sentry=z.object({action,data:z.object({issue:z.object({
  id:sentryId,title,permalink:url,web_url:url,project:z.object({slug:z.string().max(128),id:externalId.optional()}).nullish(),
  lastSeen:timestamp.nullish(),level:z.string().max(32).nullish(),count:occurrences.nullish(),assignedTo:z.object({
    type:z.string().max(32).optional(),email:z.string().email().max(320).nullish(),
  }).nullish(),
})})});
const sentryAlert=z.object({action:z.literal('triggered'),data:z.object({event:z.object({
  event_id:z.string().regex(/^[a-f0-9]{32}$/i),issue_id:sentryId,title,web_url:url,datetime:timestamp,
  level:z.string().max(32).nullish(),project:externalId,
})})});
const sentryComment=z.object({action:z.enum(['created','updated','deleted']),data:z.object({
  comment:z.string().max(32767).nullish(),project_slug:z.string().max(128),comment_id:sentryId,issue_id:sentryId,timestamp,
})});
const pagerDuty=z.object({event:z.object({id:externalId,event_type:action,occurred_at:timestamp,
  data:z.object({type:z.literal('incident'),id:externalId,title,html_url:url})})});
const dataDog=z.object({id:externalId,alertCycleKey:externalId,alertTransition:action,
  alertTitle:title,link:url,date:epoch});
const newRelic=z.object({issueId:externalId,issueTitle:title,state:action,issueUrl:url,updatedAt:epoch});

export const incidentProviderBody=taskcupUnion([sentry,sentryAlert,sentryComment,pagerDuty,dataDog,newRelic]);
export const normalizedAlert=z.object({
  externalId,title,url:z.string().nullable(),state:incidentStateSchema,occurredAt:timestamp.nullable(),
  sentry:z.object({
    action:z.enum(['created','triggered','resolved','unresolved','assigned']),
    project:z.array(z.string()),level:z.string().nullish(),count:taskcupNumber().int().min(0),
    assigneeEmail:z.string().email().nullish(),
  }).optional(),
  comment:z.object({id:sentryId,action:sentryComment.shape.action,body:z.string().nullish()}).optional(),
});
export type NormalizedAlert=z.infer<typeof normalizedAlert>;
type Delivery={key:string;alert:NormalizedAlert;sentryIssue?:true};

export const invalidIncidentSignature=()=>new ApiError(401,'INCIDENT_SIGNATURE','Invalid incident webhook signature');

function compare(signature:string|undefined,digest:Buffer) {
  return Boolean(signature && hex.test(signature) && timingSafeEqual(Buffer.from(signature,'hex'),digest));
}

function verify(req:Request,provider:IncidentProvider,secret:string,body:Buffer) {
  const signer=createHmac('sha256',secret);
  if (provider==='sentry') {
    const stamp=req.get('sentry-hook-timestamp')??'';
    return /^\d{10}$/.test(stamp) && Math.abs(Date.now()/1000-Number(stamp))<=300 &&
      compare(req.get('sentry-hook-signature'),signer.update(body).digest());
  }
  if (provider==='pagerduty') {
    const digest=signer.update(body).digest();
    return (req.get('x-pagerduty-signature')??'').split(',').some(value=>{
      const [version,signature]=value.trim().split('=',2);
      return version==='v1' && compare(signature,digest);
    });
  }
  const stamp=req.get('x-taskcup-incident-timestamp')??'';
  if (!/^\d{10}$/.test(stamp) || Math.abs(Date.now()/1000-Number(stamp))>300) return false;
  const header=req.get('x-taskcup-incident-signature')??'';
  return header.startsWith('sha256=') && compare(header.slice(7),signer.update(stamp+'.').update(body).digest());
}

function sourceUrl(value:string|null|undefined) {
  if (!value) return null;
  try {
    const target=new URL(value);
    if (target.protocol!=='https:' || target.username || target.password) return null;
    return target.origin+target.pathname;
  } catch {
    return null;
  }
}

function eventTime(value:number) {
  const time=value<10_000_000_000?value*1000:value;
  if (time>253402300799999) throw new ApiError(400,'INVALID_INPUT','Invalid incident time');
  return new Date(time).toISOString();
}

function normalizeSentry(value:unknown,resource:string|undefined,hash:string):Delivery|null {
  if (resource==='event_alert') {
    const {data:{event}}=parse(sentryAlert,value);
    return {key:'sentry:event:'+event.event_id.toLowerCase(),alert:{
      externalId:event.issue_id,title:event.title,url:sourceUrl(event.web_url),state:'open',occurredAt:event.datetime,
      sentry:{action:'triggered',project:[event.project],level:event.level,count:1},
    }};
  }
  if (resource==='comment') {
    const {action,data}=parse(sentryComment,value);
    return {key:`sentry:comment:${data.issue_id}:${data.comment_id}:${action}:${data.timestamp}`,alert:{
      externalId:data.issue_id,title:'Sentry',state:'open',url:null,
      occurredAt:data.timestamp,comment:{id:data.comment_id,action,body:data.comment}}};
  }
  if (resource && resource!=='issue') return null;
  const {action:kind,data:{issue}}=parse(sentry,value);
  if (kind!=='created' && kind!=='resolved' && kind!=='unresolved' && kind!=='assigned') return null;
  const project=[issue.project?.slug,issue.project?.id].filter((value):value is string=>!!value);
  return {key:hash,sentryIssue:true,alert:{externalId:issue.id,title:issue.title,url:sourceUrl(issue.web_url??issue.permalink),
    state:kind==='resolved'?'resolved':'open',occurredAt:kind==='assigned'?null:issue.lastSeen??null,
    sentry:{action:kind,project,level:issue.level,count:issue.count??1,
      assigneeEmail:kind!=='assigned'?undefined:issue.assignedTo===null?null:
        issue.assignedTo?.type==='user'?issue.assignedTo.email??undefined:undefined},
  }};
}

function normalize(provider:IncidentProvider,value:unknown,deliveryKey:string,resource?:string):Delivery|null {
  switch (provider) {
    case 'sentry': return normalizeSentry(value,resource,deliveryKey);
    case 'pagerduty': {
      const {event:{event_type:type}}=parse(z.object({event:z.object({id:externalId,event_type:action,occurred_at:timestamp})}),value);
      if (!['incident.triggered','incident.reopened','incident.unacknowledged','incident.acknowledged','incident.resolved'].includes(type)) return null;
      const {event:{data,id,occurred_at:occurredAt}}=parse(pagerDuty,value);
      return {key:id,alert:{externalId:data.id,title:data.title,url:sourceUrl(data.html_url),
        state:type==='incident.resolved'?'resolved':'open',occurredAt}};
    }
    case 'datadog': {
      const event=parse(dataDog,value);
      if (!['Triggered','Re-Triggered','Recovered','Warn','Re-Warn','No Data','Re-No Data'].includes(event.alertTransition)) return null;
      return {key:event.id,alert:{externalId:event.alertCycleKey,title:event.alertTitle,url:sourceUrl(event.link),
        state:event.alertTransition==='Recovered'?'resolved':'open',occurredAt:eventTime(event.date)}};
    }
    case 'new-relic': {
      const event=parse(newRelic,value);
      if (!['ACTIVATED','ACKNOWLEDGED','CLOSED'].includes(event.state)) return null;
      return {key:deliveryKey,alert:{externalId:event.issueId,title:event.issueTitle,url:sourceUrl(event.issueUrl),
        state:event.state==='CLOSED'?'resolved':'open',occurredAt:eventTime(event.updatedAt)}};
    }
  }
}

export function incidentDelivery(req:Request,provider:IncidentProvider,secret:string,raw:unknown) {
  if (!Buffer.isBuffer(raw) || !verify(req,provider,secret,raw)) throw invalidIncidentSignature();
  let value:unknown;
  try {
    value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));
  } catch {
    throw new ApiError(400,'INVALID_INPUT','Invalid incident webhook JSON');
  }
  if (provider==='sentry' && req.get('sentry-hook-resource')==='installation') {
    parse(z.object({action,installation:z.object({uuid:z.string().guid()})}),value);
    return null;
  }
  const deliveryKey=createHash('sha256').update(raw).digest('hex');
  return normalize(provider,value,deliveryKey,req.get('sentry-hook-resource'));
}
