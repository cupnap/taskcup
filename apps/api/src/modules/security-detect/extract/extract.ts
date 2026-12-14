// eslint-disable-next-line taskcup/outbound-client -- Talks only to the local parser container over its unix socket.
import {request} from 'node:http';
import type {DetectionUnscanned} from '@taskcup/shared';
import {positiveSetting} from '../../../core/token-admission';

type Gap = 'embeddedDocument'|'encrypted';
export type Extracted = {
  text:string;truncated:boolean;pages?:{checked:number;total:number};gap?:Gap;images?:true;
} | {reason:DetectionUnscanned};
const gaps = new Set<unknown>(['embeddedDocument','encrypted'] satisfies Gap[]);
const maxOutput = 16_000_000;
const refusals = new Set<DetectionUnscanned>(['tooLarge','timeout','unsupportedType','parseError','limitsExceeded']);
export const extractorConfigured = () => !!process.env.SECURITY_DETECT_EXTRACT_SOCKET;

// The parser service refuses bodies over its own limit (EXTRACT_MAX_BYTES, set from the same variable):
// a larger scan limit would only turn big documents into retries of an unavailable parser.
export function documentScanLimit() {
  const scan = positiveSetting('SECURITY_DETECT_SCAN_MAX_BYTES',20_000_000);
  const parser = positiveSetting('SECURITY_DETECT_EXTRACT_MAX_BYTES',25_000_000);
  if (scan>parser) throw Error(`SECURITY_DETECT_SCAN_MAX_BYTES=${scan} exceeds the document parser limit SECURITY_DETECT_EXTRACT_MAX_BYTES=${parser}; `+
    'raise SECURITY_DETECT_EXTRACT_MAX_BYTES for both the API and the extract service, or lower the scan limit');
  return scan;
}

// PDF and Office files are parsed in the isolated `extract` service: no network interface,
// read-only root filesystem, memory, CPU and process limits.
export function extractDocument(file:Buffer,signal:AbortSignal):Promise<Extracted> {
  const socketPath = process.env.SECURITY_DETECT_EXTRACT_SOCKET;
  if (!socketPath) return Promise.resolve({reason:'extractorUnavailable'});
  return new Promise((resolve,reject)=>{
    const unavailable = () => signal.aborted ? reject(signal.reason) : resolve({reason:'extractorUnavailable'});
    const call = request({socketPath,path:'/extract',method:'POST',signal,timeout:30_000,
      headers:{'content-type':'application/octet-stream','content-length':String(file.length)}},response=>{
      const chunks:Buffer[] = [];
      let size = 0;
      response.on('data',(chunk:Buffer)=>{
        size += chunk.length;
        if (size>maxOutput) {
          resolve({reason:'tooLarge'});
          response.destroy();
        } else chunks.push(chunk);
      });
      response.on('end',()=>{
        try {
          const result = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Extracted & {ok:boolean};
          if (result.ok===true && response.statusCode===200 && 'text' in result &&
            typeof result.text==='string' && typeof result.truncated==='boolean') {
            const {text,truncated,pages,gap,images} = result;
            resolve({text,truncated,...(pages ? {pages} : {}),...(gap && gaps.has(gap) ? {gap} : {}),...(images===true ? {images} : {})});
          } else if (result.ok===false && 'reason' in result && refusals.has(result.reason)) {
            resolve({reason:result.reason});
          } else {
            unavailable();
          }
        } catch {
          unavailable();
        }
      });
      response.on('error',unavailable);
      response.on('close',()=>{ if (!response.complete) unavailable(); });
    });
    call.on('timeout',()=>call.destroy(Error('Extraction timed out')));
    call.on('error',unavailable);
    call.end(file);
  });
}
