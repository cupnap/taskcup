import {AsyncLocalStorage} from 'node:async_hooks';
import type {OutboundResponse} from '../../../core/outbound';

type Pause={until:number};
const pauses=new AsyncLocalStorage<Pause>();

// https://www.rfc-editor.org/rfc/rfc9110#field.retry-after: seconds, or a date read by the clock of the source.
export function retryAfterMs(headers:OutboundResponse['headers']) {
  const value=headers['retry-after'],now=Date.parse(String(headers.date));
  const ms=value && /^\d+$/.test(value)?Number(value)*1000:value && (Date.parse(value)-(Number.isFinite(now)?now:Date.now()));
  return typeof ms==='number' && Number.isSafeInteger(ms)?Math.max(0,ms):undefined;
}

// A source close to its limit answers the request and still asks to wait before the next one, as Azure DevOps does:
// https://learn.microsoft.com/en-us/azure/devops/integrate/concepts/rate-limits.
export const notePause=(headers:OutboundResponse['headers'])=>pauseFor(retryAfterMs(headers));

export function pauseFor(ms?:number) {
  const pause=pauses.getStore();
  if (pause && ms) pause.until=Math.max(pause.until,Date.now()+ms);
}

export const pauseLeft=()=>Math.max(0,(pauses.getStore()?.until??0)-Date.now());

// Whatever `run` has read is kept; the wait the source asked for meanwhile is handed to `wait` afterwards.
export async function observePause<T>(run:()=>Promise<T>,wait:(ms:number)=>Promise<unknown>) {
  return pauses.run({until:0},async()=>{
    try {return await run();}
    finally {
      const ms=pauseLeft();
      if (ms) await wait(ms);
    }
  });
}
