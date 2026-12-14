import {taskcupUnion,taskcupNumber,idSchema} from '@taskcup/shared';
import {z} from 'zod';
import {ApiError,parse} from '../../core';
import {outboundUrl} from '../../core/outbound-policy';
import {automationChainHeader,webhookTokenHeader} from './webhook-chain';

const input=()=>new ApiError(400,'INVALID_INPUT','Invalid outgoing action configuration');
const body=z.string().max(16000).regex(/^[^\0\p{Cs}]*$/u);
const text=body.refine(v=>v.length>0);
const title=z.string().trim().min(1).max(255).regex(/^[^\p{Cc}\p{Cs}]*$/u);
const bool=z.enum(['true','false']);
const url=z.string().min(1).max(4000);
const phone=z.string().regex(/^\+[1-9]\d{7,14}$/);
const branch=z.string().min(1).max(200).refine(v=>
  !/[\x00-\x20\x7f~^:?*\[\\]/.test(v) && !v.includes('..') && !v.includes('@{') && v!=='@' && !v.endsWith('.') &&
  v.split('/').every(part=>!!part && !part.startsWith('.') && !part.endsWith('.lock')));
const formats={
  'automation.request':z.object({
    method:z.enum(['GET','HEAD','POST','PUT','PATCH','DELETE']).default('GET'),url,
    headers:body.optional(),body:body.optional(),waitForResponse:bool.default('true'),idempotent:bool.default('false'),
  }).strict(),
  'automation.email':z.object({to:text,subject:title,body:text,format:z.enum(['text','html']).default('text')}).strict(),
  'automation.sms':z.object({accountSid:z.string().regex(/^AC[a-fA-F0-9]{32}$/),from:taskcupUnion([phone,z.string().regex(/^MG[a-fA-F0-9]{32}$/)]),
    to:phone,message:z.string().min(1).max(1600)}).strict(),
  'automation.sns':z.object({region:z.string().regex(/^[a-z]{2}(?:-[a-z]+)+-[1-9]\d?$/),
    target:taskcupUnion([phone,z.string().regex(/^arn:aws:sns:[a-z0-9-]+:\d{12}:[a-zA-Z0-9_:.-]{1,256}$/)]),
    message:text,groupId:z.string().min(1).max(128).optional()}).strict(),
  'automation.confluence':z.object({url,deployment:z.enum(['cloud','data-center']).default('cloud'),
    spaceId:z.string().regex(/^[a-zA-Z0-9_~-]{1,40}$/),title,body:text,parentId:z.string().regex(/^\d{1,40}$/).optional()}).strict(),
  'automation.create-branch':z.object({repositoryId:idSchema,branch,base:branch}).strict(),
};
export type OutgoingName=keyof typeof formats;
export type Config<N extends OutgoingName>=z.output<(typeof formats)[N]>;
export type OutgoingAction={ [N in OutgoingName]:{name:N;config:Config<N>} }[OutgoingName];
export const isAutomationOutgoing=(name:string):name is OutgoingName=>Object.hasOwn(formats,name);
export const outgoingRequiresCredential=(name:OutgoingName)=>['automation.sms','automation.sns','automation.confluence'].includes(name);
export const outgoingAllowsCredential=(name:OutgoingName)=>name==='automation.request' || outgoingRequiresCredential(name);

export function validateAutomationOutgoing(name:string,config:Readonly<Record<string,string>>) {
  if (!isAutomationOutgoing(name)) throw input();
  const schema=formats[name];
  for (const key of Object.keys(config))
    if (!Object.hasOwn(schema.shape,key)) throw input();
  for (const [key,field] of Object.entries(schema.shape)) {
    const value=config[key];
    if (value?.includes('{{') && !['method','waitForResponse','idempotent','format','accountSid','region','deployment'].includes(key)) continue;
    if (!field.safeParse(value).success) throw input();
  }
  if ((name==='automation.request' || name==='automation.confluence') && !config.url?.includes('{{'))
    checkedUrl(config.url!,name==='automation.confluence');
  if (name==='automation.confluence') {
    if (config.url?.includes('{{') || checkedUrl(config.url!,true).search) throw input();
    if (config.deployment!=='data-center' && !config.spaceId?.includes('{{') && !/^\d{1,40}$/.test(config.spaceId!)) throw input();
  }
  if (name==='automation.request' && config.headers && !config.headers.includes('{{')) ordinaryHeaders(config.headers);
}

export function parseOutgoing(name:OutgoingName,config:Readonly<Record<string,string>>):OutgoingAction {
  const normalized=Object.fromEntries(Object.entries(config).filter(([,value])=>value!=='')) as Record<string,string>;
  const result={name,config:parse(formats[name],normalized)} as OutgoingAction;
  if (result.name==='automation.request') {
    checkedUrl(result.config.url);
    ordinaryHeaders(result.config.headers);
    if (result.config.body && ['GET','HEAD'].includes(result.config.method)) throw input();
  }
  if (result.name==='automation.confluence') {
    if (checkedUrl(result.config.url,true).search || (result.config.deployment==='cloud' && !/^\d{1,40}$/.test(result.config.spaceId))) throw input();
  }
  return result;
}
export function checkedUrl(value:string,protectedRequest=false) {
  const parsed=outboundUrl(value);
  if (parsed.hash || (protectedRequest && parsed.protocol!=='https:')) throw input();
  return parsed;
}
const ordinaryNames=new Set(['accept','content-type','if-match','if-none-match','user-agent']);
export const headerValue=z.string().min(1).max(4096).regex(/^[\t\x20-\x7e\x80-\xff]+$/);
export function ordinaryHeaders(value?:string):Record<string,string> {
  if (!value) return {};
  let source:unknown;
  try {source=JSON.parse(value) as unknown;} catch {throw input();}
  if (!source || Array.isArray(source) || typeof source!=='object') throw input();
  const result:Record<string,string>={};
  for (const [key,v] of Object.entries(source)) {
    const name=key.toLowerCase();
    if (!ordinaryNames.has(name) || !headerValue.safeParse(v).success || Object.hasOwn(result,name)) throw input();
    result[name]=v as string;
  }
  return result;
}
const blockedSecretHeader=/^(?:host|connection|proxy-.*|transfer-encoding|content-length|upgrade|te|trailer|expect|keep-alive|idempotency-key)$/i;
const reservedAutomationHeaders=new Set([automationChainHeader.toLowerCase(),webhookTokenHeader.toLowerCase()]);
export function requestSecretHeaderAllowed(header:string) {
  return !blockedSecretHeader.test(header) && !reservedAutomationHeaders.has(header.toLowerCase());
}
export const credentialInput=z.object({
  version:taskcupNumber().int().min(1).max(2147483647),secret:z.string().min(1).max(4096).regex(/^[^\0\p{Cs}]*$/u),
  header:z.string().regex(/^[a-zA-Z0-9!#$%&'*+.^_`|~-]{1,60}$/).refine(requestSecretHeaderAllowed).optional(),
}).strict();
export const awsCredentials=z.object({
  accessKeyId:z.string().regex(/^[A-Z0-9]{16,128}$/),secretAccessKey:z.string().min(20).max(128).regex(/^[a-zA-Z0-9+/=]+$/),
  sessionToken:headerValue.optional(),
}).strict();
export function readAwsCredentials(value:string) {
  let data:unknown;
  try {data=JSON.parse(value) as unknown;} catch {throw input();}
  return parse(awsCredentials,data);
}
