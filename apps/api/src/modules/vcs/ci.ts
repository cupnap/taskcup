import { createHash } from 'node:crypto';
import {taskcupPipeline,  devopsRecordSchema, type DevopsRecordInput } from '@taskcup/shared';
import { z } from 'zod';
import { issueKeys } from './items';

type Update = Exclude<DevopsRecordInput,{deleted:true}>;
type ExecutionStatus = Extract<Update,{kind:'build'}>['status'];
type Environment = Extract<Update,{kind:'deployment'}>['environment'];

export const commitHash = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i).toLowerCase();
const nativeDisplay = (value:string, length:number, fallback:string) =>
  providerText(value,length).replace(/\s+/gu,' ').trim() || fallback;

export function providerText(value:string, length:number, multiline=false) {
  const sanitized = value.replace(/[\p{Cc}\p{Cs}]/gu,character =>
    multiline && (character==='\n' || character==='\r' || character==='\t') ? character : ' ');
  // Truncate at a complete Unicode character while respecting the schema's UTF-16 length.
  return sanitized.slice(0,length).replace(/\p{Cs}$/u,'');
}

function nativeIdentity(value:string, length:number) {
  if (value.length<=length && value.trim() && !/[\p{Cc}\p{Cs}]/u.test(value)) return value.trim();
  const suffix = createHash('sha256').update(value,'utf16le').digest('hex').slice(0,16);
  return nativeDisplay(value,length-suffix.length-1,'record')+'-'+suffix;
}

function nativeUrl(value:string|null|undefined) {
  if (!value || value.length>2048 || /[\p{Cc}\p{Cs}]/u.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password || !['https:','http:'].includes(url.protocol)) return null;
    url.search = '';
    url.hash = '';
    return url.href.length<=2048 ? url.href : null;
  } catch { return null; }
}

const nativeEnvelope = z.object({record:z.object({
  pipelineId:z.string(),externalId:z.string(),displayName:z.string(),url:z.string().nullish(),
  environment:z.object({id:z.string(),name:z.string()}).passthrough().optional(),
}).passthrough(),commit:commitHash.nullish()});

export const nativeRecordSchema = taskcupPipeline(nativeEnvelope.pipe(z.preprocess(({record,commit}:z.output<typeof nativeEnvelope>)=>{
  const {environment,...fields} = record;
  return {commit,record:{
    ...fields,pipelineId:nativeIdentity(record.pipelineId,250),externalId:nativeIdentity(record.externalId,250),
    displayName:nativeDisplay(record.displayName,350,record.externalId ? nativeDisplay(record.externalId,350,'CI') : 'CI'),
    url:nativeUrl(record.url),
    ...(environment && {environment:{
      ...environment,id:nativeDisplay(environment.id,200,'environment'),name:nativeDisplay(environment.name,200,'Environment'),
    }}),
  }};
},z.object({record:devopsRecordSchema,commit:commitHash.nullish()}))));
export type NativeRecord = z.output<typeof nativeRecordSchema>;

const states:Record<string,ExecutionStatus> = {
  blocked:'pending',created:'pending',expected:'pending',manual:'pending',pending:'pending',queued:'pending',
  requested:'pending',scheduled:'pending',waiting:'pending',waiting_for_resource:'pending',preparing:'pending',
  inprogress:'in_progress',in_progress:'in_progress',running:'in_progress',startup_failure:'failed',
  error:'failed',failed:'failed',failure:'failed',timed_out:'failed',action_required:'failed',
  success:'successful',successful:'successful',canceled:'cancelled',cancelled:'cancelled',stopped:'cancelled',
  skipped:'cancelled',inactive:'rolled_back',rolled_back:'rolled_back',
};
export function executionStatus(value:string):ExecutionStatus {
  const status = value.toLowerCase();
  return Object.hasOwn(states,status) ? states[status]! : 'unknown';
}

const phaseOrdinal:Record<ExecutionStatus,number> = {
  unknown:0,pending:1,in_progress:2,failed:3,cancelled:4,successful:5,rolled_back:6,
};
// Some providers emit multiple statuses at timestamp precision of one second.
export function revision(time:string,status:ExecutionStatus) {
  // Shift the epoch to year 0001 to retain the ordering for imported historical timestamps.
  return (Date.parse(time)+62135596800000)*16+phaseOrdinal[status];
}

export function environmentType(value:string):Environment['type'] {
  switch (value.toLowerCase()) {
    case 'prod': case 'production': return 'production';
    case 'stage': case 'staging': return 'staging';
    case 'test': case 'testing': case 'qa': return 'testing';
    case 'dev': case 'development': return 'development';
    default: return 'unmapped';
  }
}

export function matchedKeys(...texts:(string|null|undefined)[]) {
  return issueKeys(...texts.map(value=>value ?? null)).filter(key=>key.length<=100).slice(0,50);
}

export function hashFromCommitUrl(url:string|null|undefined) {
  if (!url) return null;
  const parsed = commitHash.safeParse(new URL(url).pathname.split('/').at(-1));
  return parsed.success ? parsed.data : null;
}
