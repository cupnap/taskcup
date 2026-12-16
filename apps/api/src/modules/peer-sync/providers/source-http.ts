import {AsyncLocalStorage} from 'node:async_hooks';
import {Logger} from '@nestjs/common';
import {z} from 'zod';
import type {OutboundResponse} from '../../../core/outbound';
import {SourceFailure} from '../project-source';
import type {PeerTransport} from '../remote-transport';

export const invalid=()=>new SourceFailure('invalid-response');
// A refused request keeps its status, so a refused write reports why the source did not take it.
export const rejected=(status:number)=>new SourceFailure('invalid-response',undefined,'http-'+String(status));
export const identifier=z.string().min(1).max(255).regex(/^[^\0\p{Cc}]+$/u);
export const count=z.number().int().safe().nonnegative();
export const timestamp=z.string().max(48).refine(v=>Number.isFinite(Date.parse(v)));
const reportedValues=new Set<string>();
export type UnknownSourceValue={set:string;value:string;fallback:string};
const unknownValues=new AsyncLocalStorage<Map<string,UnknownSourceValue>>();

// Collects the unknown values sources read while `run` works, so the transfer report names them.
export async function collectUnknownValues<T>(run:()=>Promise<T>,report:(values:UnknownSourceValue[])=>Promise<void>) {
  const found=new Map<string,UnknownSourceValue>();
  try {
    return await unknownValues.run(found,run);
  } finally {
    if (found.size) await report([...found.values()]);
  }
}

// Sources add values to documented sets. An unknown value takes the fallback, so one field degrades and the record stays;
// the transfer report names the value the source sent.
export function sourceEnum<const T extends readonly [string,...string[]]>(values:T,fallback:T[number]) {
  const known=new Set<string>(values);
  return z.string().transform((value):T[number]=>{
    if (known.has(value)) return value;
    const shown=value.replace(/[^\w.-]/gu,'').slice(0,40);
    const set=values.join('|');
    const found=unknownValues.getStore();
    if (found && found.size<100) found.set(set+':'+shown,{set,value:shown,fallback});
    if (reportedValues.size<200 && !reportedValues.has(values.join()+shown)) {
      reportedValues.add(values.join()+shown);
      Logger.warn({value:shown,fallback},'ProjectSyncUnknownValue');
    }
    return fallback;
  });
}

export function read<S extends z.ZodType>(schema:S,raw:unknown):z.output<S> {
  const result=schema.safeParse(raw);
  if (!result.success) throw invalid();
  return result.data;
}

export function checkStatus(reply:Pick<OutboundResponse,'status'|'headers'>,hasCursor=false) {
  if (reply.status===401) throw new SourceFailure('authorization');
  if ([403,404,410].includes(reply.status)) throw new SourceFailure('unavailable');
  if (reply.status===429 || reply.status>=500) {
    const value=reply.headers['retry-after'];
    const now=Date.parse(String(reply.headers.date));
    const ms=value && /^\d+$/.test(value)?Number(value)*1000:value && (Date.parse(value)-(Number.isFinite(now)?now:Date.now()));
    throw new SourceFailure('retry',typeof ms==='number' && Number.isSafeInteger(ms)?Math.max(0,ms):undefined);
  }
  if (hasCursor && reply.status===400) throw new SourceFailure('invalid-cursor');
  if (reply.status<200 || reply.status>=300) throw rejected(reply.status);
}

export async function pageResponse(transport:PeerTransport,path:string,hasCursor=false) {
  const reply=await transport.readPage(path);
  checkStatus(reply,hasCursor);
  try {return JSON.parse(reply.body.toString('utf8')) as unknown;}
  catch {throw invalid();}
}

export function offset(page:string|null) {
  if (page===null) return 0;
  if (!/^\d{1,9}$/u.test(page)) throw new SourceFailure('invalid-cursor');
  return Number(page);
}

export function nextOffset(start:number,received:number,more:boolean) {
  if (!more) return null;
  if (!received) throw invalid();
  return String(start+received);
}
