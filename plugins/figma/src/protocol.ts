import {timingSafeEqual} from 'node:crypto';
export {designFromUrl,previewUrl,type Design} from './design.ts';

export type DevStatus = 'NONE' | 'READY_FOR_DEV' | 'COMPLETED';
export type FigmaEvent = {kind:'ping'} | {kind:'file'; fileKey:string; time:number; deleted:boolean} |
  {kind:'status'; fileKey:string; nodeId:string; time:number; status:DevStatus};
export type SyncState = {linkedAt:number; changedAt:number|null; statusAt:number|null; status:DevStatus|null; unavailable:boolean};

const fileKeyPattern=/^[A-Za-z0-9]{8,64}$/;
const nodeIdPattern=/^[0-9]{1,12}:[0-9]{1,12}$/;

export function decodeFigmaEvent(value:unknown,passcode:string):FigmaEvent|null {
  if (!value || typeof value!=='object' || Array.isArray(value)) return null;
  const event=value as Record<string,unknown>;
  if (typeof event.passcode!=='string' || event.passcode.length>100) return null;
  const supplied=Buffer.from(event.passcode);
  const expected=Buffer.from(passcode);
  if (!expected.length || supplied.length!==expected.length || !timingSafeEqual(supplied,expected)) return null;
  if (!(typeof event.webhook_id==='number' && Number.isInteger(event.webhook_id) && event.webhook_id>0) &&
      !(typeof event.webhook_id==='string' && /^[1-9][0-9]{0,31}$/.test(event.webhook_id))) return null;
  if (typeof event.timestamp!=='string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(event.timestamp)) return null;
  const time=Date.parse(event.timestamp);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0,19)!==event.timestamp.slice(0,19)) return null;
  if (event.event_type==='PING') return {kind:'ping'};
  if (typeof event.file_key!=='string' || !fileKeyPattern.test(event.file_key)) return null;
  if (event.event_type==='FILE_UPDATE' || event.event_type==='FILE_DELETE')
    return {kind:'file',fileKey:event.file_key,time,deleted:event.event_type==='FILE_DELETE'};
  if (event.event_type!=='DEV_MODE_STATUS_UPDATE' || typeof event.node_id!=='string' || !nodeIdPattern.test(event.node_id) ||
      (event.status!=='NONE' && event.status!=='READY_FOR_DEV' && event.status!=='COMPLETED')) return null;
  return {kind:'status',fileKey:event.file_key,nodeId:event.node_id,time,status:event.status};
}

export function applyFigmaEvent(state:SyncState,event:FigmaEvent,nodeId:string|null):SyncState {
  if (event.kind==='ping') return state;
  if (event.kind==='status') {
    if (event.nodeId!==nodeId || (state.statusAt!==null && state.statusAt>=event.time)) return state;
    return {...state,statusAt:event.time,status:event.status};
  }
  if (event.time<=state.linkedAt || (state.changedAt!==null && state.changedAt>=event.time)) return state;
  return {...state,changedAt:event.time,unavailable:event.deleted};
}
