import {createHmac,timingSafeEqual} from 'node:crypto';
import {taskcupUnion,taskcupNumber,crmOccurredAtSchema,type CrmNativeFeedback,type CrmProvider} from '@taskcup/shared';
import {z} from 'zod';
import {ApiError} from '../../core';

type Headers=(name:string)=>string|undefined;
const window=5*60_000;
const text=z.string().min(1).max(200);
const body=z.string().max(65_536);
const invalid=()=>new ApiError(401,'INVALID_SIGNATURE','Invalid CRM webhook signature');

function same(expected:Buffer,received:string|undefined,encoding:'base64'|'hex') {
  if (!received) return false;
  const value=Buffer.from(received,encoding);
  return value.length===expected.length && timingSafeEqual(value,expected);
}

function fresh(time:number,now:number) {
  return Number.isFinite(time) && Math.abs(now-time)<=window;
}

// HubSpot v3 (https://developers.hubspot.com/docs/api/webhooks/validating-requests):
// base64 HMAC-SHA256 of method, full URI, body and the millisecond timestamp.
function hubspot(header:Headers,secret:string,raw:Buffer,url:string,now:number) {
  const timestamp=header('x-hubspot-request-timestamp')??'';
  const signed=createHmac('sha256',secret).update('POST'+url).update(raw).update(timestamp).digest();
  return fresh(Number(timestamp),now) && same(signed,header('x-hubspot-signature-v3'),'base64');
}

// Zendesk (https://developer.zendesk.com/documentation/webhooks/verifying/): base64 HMAC-SHA256 of timestamp and body.
function zendesk(header:Headers,secret:string,raw:Buffer,now:number) {
  const timestamp=header('x-zendesk-webhook-signature-timestamp')??'';
  const signed=createHmac('sha256',secret).update(timestamp).update(raw).digest();
  return fresh(Date.parse(timestamp),now) && same(signed,header('x-zendesk-webhook-signature'),'base64');
}

// ServiceNow outbound REST messages and Salesforce flows sign with a scripted HMAC over "timestamp.body".
function relay(header:Headers,secret:string,raw:Buffer,now:number) {
  const timestamp=header('x-taskcup-crm-timestamp')??'';
  const signature=/^sha256=([0-9a-f]{64})$/i.exec(header('x-taskcup-crm-signature')??'')?.[1];
  const signed=createHmac('sha256',secret).update(timestamp+'.').update(raw).digest();
  return /^\d{1,12}$/.test(timestamp) && fresh(Number(timestamp)*1000,now) && same(signed,signature,'hex');
}

const hubspotEvents=z.array(z.object({
  eventId:taskcupNumber().int().nonnegative(),subscriptionType:z.string().max(100),objectId:taskcupNumber().int().positive(),
  propertyName:z.string().max(100).optional(),propertyValue:z.string().max(200).optional(),
  occurredAt:taskcupNumber().int().positive().max(253_402_300_799_999),
}).passthrough()).max(100);
const zendeskComment=z.object({
  id:taskcupUnion([text,taskcupNumber().int().safe().positive()]),body:body.optional(),is_public:z.boolean().optional(),
}).passthrough();
const zendeskEvent=z.object({
  id:text,type:z.string().max(120),time:crmOccurredAtSchema,detail:z.object({id:text}).passthrough(),
  event:z.object({current:z.unknown().optional(),comment:z.unknown().optional()}).passthrough(),
}).passthrough();
const serviceNowRecord=z.object({
  sys_id:z.string().regex(/^[a-f0-9]{32}$/i),
  sys_mod_count:taskcupUnion([z.string().regex(/^\d{1,9}$/),taskcupNumber().int().nonnegative().max(999_999_999)]),
  sys_updated_on:z.string().max(40),state:z.string().max(80).optional(),work_notes:body.optional(),comments:body.optional(),
}).passthrough();
const salesforceChange=z.object({
  Id:z.string().regex(/^500[a-zA-Z0-9]{12}(?:[a-zA-Z0-9]{3})?$/),LastModifiedDate:crmOccurredAtSchema,
  Status:z.string().max(80).optional(),
  CaseComment:z.object({Id:z.string().min(1).max(18),CommentBody:body,IsPublished:z.boolean().optional()}).optional(),
}).passthrough();

function json(raw:Buffer) {
  try {return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw)) as unknown;}
  catch {throw new ApiError(400,'INVALID_INPUT','Invalid CRM webhook JSON');}
}

function parse<T>(schema:z.ZodType<T>,value:unknown) {
  const result=schema.safeParse(value);
  if (!result.success) throw new ApiError(400,'INVALID_INPUT','Unsupported CRM webhook payload');
  return result.data;
}

function serviceNowTime(value:string) {
  return parse(crmOccurredAtSchema,value.replace(' ','T')+(/(?:Z|[+-]\d\d:?\d\d)$/.test(value)?'':'Z'));
}

// Each provider's own webhook format, translated into the change records the project already accepts.
export function nativeChanges(provider:CrmProvider,header:Headers,secret:string,raw:Buffer,url:string,now=Date.now()):CrmNativeFeedback[] {
  const verified=provider==='hubspot'?hubspot(header,secret,raw,url,now)
    :provider==='zendesk'?zendesk(header,secret,raw,now):relay(header,secret,raw,now);
  if (!verified) throw invalid();
  const value=json(raw);
  switch (provider) {
    case 'hubspot':
      return parse(hubspotEvents,value).flatMap(event=>event.subscriptionType==='ticket.propertyChange'
        && event.propertyName==='hs_pipeline_stage' && event.propertyValue
        ? [{eventId:'hubspot:'+event.eventId,recordId:String(event.objectId),occurredAt:new Date(event.occurredAt).toISOString(),
          status:event.propertyValue}] : []);
    case 'zendesk': {
      const event=parse(zendeskEvent,value);
      const base={eventId:'zendesk:'+event.id,recordId:event.detail.id,occurredAt:event.time};
      if (event.type==='zen:event-type:ticket.status_changed')
        return [{...base,status:parse(z.string().min(1).max(80),event.event.current).toLowerCase()}];
      if (event.type==='zen:event-type:ticket.comment_added') {
        const comment=parse(zendeskComment.required({body:true}),event.event.comment);
        return comment.body.trim()?[{...base,comment:{id:String(comment.id),body:comment.body,internal:comment.is_public!==true}}]:[];
      }
      // https://developer.zendesk.com/api-reference/webhooks/event-types/ticket-events/
      if (event.type==='zen:event-type:ticket.comment_made_private') {
        const comment=parse(zendeskComment,event.event.comment);
        return [{...base,commentPrivacy:{id:String(comment.id),action:'make-private'}}];
      }
      if (event.type==='zen:event-type:ticket.comment_redacted') {
        const comment=parse(zendeskComment.required({body:true}),event.event.comment);
        return [{...base,commentPrivacy:{id:String(comment.id),action:'redact',body:comment.body.trim()?comment.body:'▇▇▇▇'}}];
      }
      return [];
    }
    case 'servicenow': {
      const record=parse(serviceNowRecord,value);
      const change={eventId:'servicenow:'+record.sys_id.toLowerCase()+':'+record.sys_mod_count,recordId:record.sys_id,
        occurredAt:serviceNowTime(record.sys_updated_on)};
      const internal=record.work_notes?.trim()||undefined;
      const external=record.comments?.trim()||undefined;
      if (!record.state && !internal && !external) return [];
      const main={...change,...record.state&&{status:record.state},
        ...(internal||external)&&{comment:{id:change.eventId,body:internal??external!,internal:Boolean(internal)}}};
      if (!internal || !external) return [main];
      const eventId=change.eventId+':comment';
      return [main,{...change,eventId,comment:{id:eventId,body:external}}];
    }
    case 'salesforce': {
      const record=parse(salesforceChange,value);
      const comment=record.CaseComment;
      if (!record.Status && !comment?.CommentBody.trim()) return [];
      // CaseComment.IsPublished defaults to false in Salesforce.
      const internal=comment?.IsPublished!==true;
      const eventId='salesforce:'+record.Id+':'+record.LastModifiedDate+(comment?':'+comment.Id+':'+internal:'');
      return [{eventId,recordId:record.Id,occurredAt:record.LastModifiedDate,
        ...record.Status&&{status:record.Status},
        ...comment?.CommentBody.trim()&&{comment:{id:comment.Id,body:comment.CommentBody,internal}}}];
    }
  }
}
