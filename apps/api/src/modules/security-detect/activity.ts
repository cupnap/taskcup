import type {DetectionAlert,DetectionFactor,DetectionKind,DetectionSeverity} from '@taskcup/shared';
import type {Transaction} from '../../core';
import {recordAlertChange} from './alerts';
import type {Policy} from './settings';

type ActivityKind = Exclude<DetectionKind,'dlp'>;
export type Signal = {
  id:string;kind:ActivityKind;actorId:string|null;targetId?:string|null;subject:string;weight:number;severity:DetectionSeverity;
  immediate?:boolean;origin?:string|null;minimumOrigins?:number;factors?:DetectionFactor[];
};
export type Source = {id:string;at:string};
type NewAlert = Pick<DetectionAlert,'id'|'kind'|'severity'|'status'|'version'>;
const thresholds = {massExport:'exportThreshold',massDelete:'deleteThreshold',permissionChange:'permissionThreshold',
  suspiciousLogin:'loginThreshold'} as const;

export async function correlateActivity(tx:Transaction,source:Source,signal:Signal,policy:Policy) {
  const {client} = tx;
  const {kind,subject,actorId,weight,immediate} = signal;
  // Live delivery and retries can enter the same window from separate replicas.
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['taskcup.security-detect:'+kind+':'+subject]);
  const inserted = await client.query(`INSERT INTO security_detect_signals(id,at,kind,subject,weight,origin)
    VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING`,[signal.id,source.at,kind,subject,weight,signal.origin ?? null]);
  if (!inserted.rowCount) return;
  // Suppress the whole possible hit interval only when one incident covers
  // both endpoints. Newer observations may already exist during a replay.
  const {rows:[coverage]} = await client.query<{covered:boolean}>(`
    SELECT EXISTS(SELECT FROM security_detect_alerts a
      WHERE a.kind=$1 AND a.correlation_key=$2
        AND a.created_at<=$3::timestamptz+make_interval(mins=>$4::integer)
        AND a.created_at>=(
          SELECT s.at FROM security_detect_signals s WHERE s.kind=$1 AND s.subject=$2
            AND s.at<=$3::timestamptz+make_interval(mins=>$4::integer)
          ORDER BY s.at DESC,s.id DESC LIMIT 1
        )-make_interval(mins=>$4::integer)) AS covered`,[kind,subject,source.at,policy.windowMinutes]);
  if (coverage?.covered) return;
  const minCount = immediate || kind==='controlsWeakened' ? weight : policy[thresholds[kind]];
  // A delayed retry may complete a burst whose newest event has already passed the consumer.
  const {rows:[hit]} = await client.query<{at:string;count:number}>(`
    WITH rolling AS (
      SELECT at,sum(weight) OVER(ORDER BY at RANGE BETWEEN make_interval(mins=>$4::integer) PRECEDING AND CURRENT ROW) AS count
      FROM security_detect_signals
      WHERE kind=$1 AND subject=$2 AND at>=greatest($5::timestamptz,$3::timestamptz-make_interval(mins=>$4::integer))
        AND at<=$3::timestamptz+make_interval(mins=>$4::integer)
    )
    SELECT at::text AS at,least(count,2147483647)::integer AS count FROM rolling WHERE at>=$3 AND count>=$6
    ORDER BY at LIMIT 1`,[kind,subject,source.at,policy.windowMinutes,policy.changedAt,minCount]);
  if (!hit) return;
  if (signal.minimumOrigins) {
    // One source repeating itself is reported by its own subject; this one needs several.
    const {rows:[spread]} = await client.query<{origins:number}>(`SELECT count(DISTINCT origin)::int AS origins
      FROM security_detect_signals WHERE kind=$1 AND subject=$2
        AND at BETWEEN greatest($5::timestamptz,$3::timestamptz-make_interval(mins=>$4::integer)) AND $3`,
    [kind,subject,hit.at,policy.windowMinutes,policy.changedAt]);
    if ((spread?.origins ?? 0)<signal.minimumOrigins) return;
  }
  const evidence = {count:hit.count,classifications:[],...(signal.factors?.length ? {factors:signal.factors} : {})};
  const {rows:[alert]} = await client.query<NewAlert>(`
    INSERT INTO security_detect_alerts(created_at,kind,severity,actor_id,target_id,correlation_key,evidence)
    SELECT $1::timestamptz,$2,$3,$4,$5,$6,$7
    WHERE NOT EXISTS(SELECT FROM security_detect_alerts a WHERE a.kind=$2 AND a.correlation_key=$6
      AND a.created_at BETWEEN $1::timestamptz-make_interval(mins=>$8::integer) AND $1::timestamptz+make_interval(mins=>$8::integer))
    RETURNING id,kind,severity,status,version`,
  [hit.at,kind,signal.severity,actorId,signal.targetId ?? null,subject,evidence,policy.windowMinutes]);
  if (!alert) return;
  await client.query(`
    INSERT INTO security_detect_alert_activity(alert_id,signal_id,at,weight)
    SELECT $1,id,at,weight FROM security_detect_signals
    WHERE kind=$2 AND subject=$3 AND at BETWEEN greatest($6::timestamptz,$4::timestamptz-make_interval(mins=>$5::integer)) AND $4
    ORDER BY at DESC,id DESC LIMIT 100`,[alert.id,kind,subject,hit.at,policy.windowMinutes,policy.changedAt]);
  await recordAlertChange(tx,alert,actorId);
}
