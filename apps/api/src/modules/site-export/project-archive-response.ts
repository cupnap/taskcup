import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { StreamableFile } from '@nestjs/common';
import type { Response } from 'express';
import type { ActorRequest } from '../../core';
import { chargeRead } from '../../core/api-admission';

const archiveIdleMs = 90_000;
const burstBytes = 1024 ** 2;
const burstIntervalMs = 1000/32;

export async function* chargeProjectLines(req:ActorRequest,lines:AsyncIterable<string>,signal:AbortSignal) {
  if (!req.chargeReadQuota) {
    yield* lines;
    return;
  }
  let batch:string[] = [];
  let bytes = 0;
  const admit = () => chargeRead(req,async afterWait=>{
    signal.throwIfAborted();
    // The records were read against a previous visibility snapshot. Resume with
    // a fresh export if admission waited instead of sending that snapshot.
    if (afterWait) throw new Error('Project archive quota admission waited');
    return batch;
  },{rows:value=>value.length});
  try {
    for await (const line of lines) {
      if (line.startsWith('{"kind":')) {
        batch.push(line);
        bytes+=Buffer.byteLength(line);
        if (batch.length<32 && bytes<burstBytes) continue;
        yield* await admit();
        batch=[];
        bytes=0;
      } else {
        if (batch.length) yield* await admit();
        batch=[];
        bytes=0;
        yield line;
      }
    }
  } catch {
    if (!signal.aborted) yield JSON.stringify({error:{
      code:'SITE_PROJECT_EXPORT_INTERRUPTED',message:'Project export was interrupted. Download a new archive.',
    }})+'\n';
  }
}

async function* pacedLines(lines:AsyncIterable<string>,signal:AbortSignal,progress:()=>void) {
  let next = performance.now();
  let bytes = 0;
  for await (const line of lines) {
    signal.throwIfAborted();
    progress();
    yield line;
    bytes += Buffer.byteLength(line);
    if (bytes<burstBytes) continue;
    // Bound a fast connection's write bursts into the browser's disk cache.
    const now = performance.now();
    next = Math.max(now,next+burstIntervalMs);
    if (next>now) await delay(next-now,undefined,{signal});
    bytes = 0;
  }
}

export function projectArchiveResponse(res:Response|undefined, disposition:string, head:boolean,
  lines:(signal:AbortSignal)=>AsyncIterable<string>) {
  const headers = {type:'application/x-ndjson',disposition};
  res?.setHeader('X-Accel-Buffering','no');
  if (head) return new StreamableFile(Readable.from([]),headers);

  const abort = new AbortController();
  // Refresh only as the HTTP stream pulls bytes. A stuck consumer or producer
  // hits the same deadline, independent of the socket's own timeout accounting.
  const idle = setTimeout(()=>{close();res?.destroy();},archiveIdleMs).unref();
  const body = Readable.from(pacedLines(lines(abort.signal),abort.signal,()=>idle.refresh()),
    {objectMode:false,highWaterMark:1});
  const close = () => {
    clearTimeout(idle);
    abort.abort();
    body.destroy();
  };
  res?.once('close',close);
  if (!res) body.once('close',()=>clearTimeout(idle));
  if (res?.destroyed) close();
  return new StreamableFile(body,headers).setErrorLogger(()=>undefined)
    .setErrorHandler((_error,response)=>{if (!response.destroyed) response.destroy?.();});
}
