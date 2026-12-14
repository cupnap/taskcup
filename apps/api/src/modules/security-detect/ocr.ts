import type {DetectionUnscanned} from '@taskcup/shared';
import type {Database} from '../../core';
import {siteOutbound} from '../../core/outbound';
import type {Connection} from './settings';

export const ocrConfigured = () => !!process.env.SECURITY_DETECT_OCR_URL;

const requestTimeoutMs = 30_000;
const reservationMs = 60_000;
const retryAfterMs = 1000;
type Admission = {reservationId:string}|{reason:'ocrUnavailable'|'ocrQuota'}|{retryAfterMs:number};
type Recognition = {text:string}|{reason:DetectionUnscanned}|{retryAfterMs:number};

function lockBudget(client:Connection,projectId:string) {
  return client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['taskcup.security-detect.ocr:'+projectId]);
}

function reserve(db:Database,projectId:string):Promise<Admission> {
  return db.transaction(async ({client})=>{
    await lockBudget(client,projectId);
    const {rows:[budget]} = await client.query<{enabled:boolean;limit:number;used:number;pending:number}>(
      `SELECT ocr_enabled AS enabled,ocr_daily_limit AS limit,
        coalesce((SELECT used FROM security_detect_ocr_usage WHERE project_id=$1 AND day=current_date),0) AS used,
        (SELECT count(*)::int FROM security_detect_ocr_reservations
          WHERE project_id=$1 AND day=current_date AND expires_at>statement_timestamp()) AS pending
      FROM security_detect_settings WHERE singleton`,[projectId]);
    if (!budget?.enabled) return {reason:'ocrUnavailable'};
    if (budget.used>=budget.limit) return {reason:'ocrQuota'};
    if (budget.used+budget.pending>=budget.limit) return {retryAfterMs};
    const {rows:[reservation]} = await client.query<{id:string}>(`INSERT INTO security_detect_ocr_reservations(project_id,day,expires_at)
      VALUES($1,current_date,clock_timestamp()+$2::integer*interval '1 millisecond') RETURNING id`,[projectId,reservationMs]);
    return {reservationId:reservation!.id};
  });
}

function settle(db:Database,projectId:string,reservationId:string,recognized:boolean) {
  return db.transaction(async ({client})=>{
    // A reservation cannot be debited after another worker has reclaimed its expired slot.
    await lockBudget(client,projectId);
    const {rowCount} = await client.query(`WITH settled AS (
        DELETE FROM security_detect_ocr_reservations WHERE id=$1 RETURNING project_id,day,expires_at
      )
      INSERT INTO security_detect_ocr_usage AS u(project_id,day,used)
      SELECT project_id,day,1 FROM settled WHERE $2::boolean AND expires_at>statement_timestamp()
      ON CONFLICT (project_id,day) DO UPDATE SET used=u.used+1`,[reservationId,recognized]);
    return rowCount===1;
  });
}

async function requestText(db:Database,base:string,image:Buffer,signal:AbortSignal) {
  try {
    const deadline = AbortSignal.any([signal,AbortSignal.timeout(requestTimeoutMs)]);
    const reply = await siteOutbound(db.pool).request(new URL('/ocr',base).toString(),{method:'POST',body:image,signal:deadline,
      headers:{'content-type':'application/octet-stream'},captureBytes:4_000_000});
    if (reply.status!==200) return;
    const body = JSON.parse(reply.body.toString('utf8')) as {text?:unknown}|null;
    signal.throwIfAborted();
    if (typeof body?.text==='string') return body.text;
  } catch {
    signal.throwIfAborted();
  }
}

// Recognition is opt-in. Each project has a daily allowance so one project cannot
// consume the whole recognition service.
export async function recognizeImage(db:Database,projectId:string,image:Buffer,signal:AbortSignal)
  :Promise<Recognition> {
  const base = process.env.SECURITY_DETECT_OCR_URL;
  if (!base) return {reason:'ocrUnavailable'};
  signal.throwIfAborted();
  const admission = await reserve(db,projectId);
  if (!('reservationId' in admission)) return admission;
  let text:string|undefined;
  let debited:boolean;
  try {
    text = await requestText(db,base,image,signal);
  } finally {
    debited = await settle(db,projectId,admission.reservationId,text!==undefined);
  }
  return text!==undefined && debited ? {text} : {reason:'ocrUnavailable'};
}
