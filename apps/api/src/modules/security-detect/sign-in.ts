import {createHmac} from 'node:crypto';
import type {DeliveredEvent,DetectionAlert,DetectionFactor} from '@taskcup/shared';
import type {Database,Transaction} from '../../core';
import {clusterSigningKey} from '../../core/pagination';
import {correlateActivity,type Source} from './activity';
import {recordAlertChange} from './alerts';
import {distanceKm,locate} from './geo';
import {stableId} from './ids';
import type {Policy} from './settings';

type SignIn = Extract<DeliveredEvent,{type:'security-detect.sign-in'}>['payload'];
type Known = {history:boolean;device:boolean;network:boolean;observed:string|null;failures:number;
  countries:boolean;country:boolean;asns:boolean;asn:boolean;at:string|null;latitude:number|null;longitude:number|null;hours:number|null};
// A routine change (browser update, another address in the same network) scores below the threshold.
const weights:Partial<Record<DetectionFactor,number>> = {newDevice:40,newNetwork:30,afterFailures:50,newCountry:40,newAsn:20,impossibleTravel:70};
const travelKmPerHour = 1000;
// City-level GeoIP is coarse: nearby places are not treated as travel.
const travelMinimumKm = 500;
const alertScore = 60;
const highScore = 100;
const failuresBeforeSuccess = 3;

const accountSubject = (payload:Pick<SignIn,'id'|'login'>) =>
  payload.id ? 'account:'+payload.id : payload.login ? 'login:'+payload.login : null;

export async function correlateSignIn(db:Database,tx:Transaction,source:Source,payload:SignIn,policy:Policy) {
  if (!payload.failed) return assessSignIn(tx,source,payload,policy);
  const key = await clusterSigningKey(db,tx.client);
  const origin = payload.address ? createHmac('sha256',key).update('security-detect.sign-in\0'+payload.address).digest('hex') : null;
  if (origin) await correlateActivity(tx,source,{id:source.id,kind:'suspiciousLogin',actorId:null,subject:origin,weight:1,
    severity:'high',origin,factors:['failedAttempts']},policy);
  const account = accountSubject(payload);
  // Attempts spread over many addresses against one account stay under any per-address limit.
  if (account) await correlateActivity(tx,source,{id:stableId(source.id,'account'),kind:'suspiciousLogin',actorId:null,
    targetId:payload.id,subject:account,weight:1,severity:'high',origin,minimumOrigins:2,factors:['failedAttempts','manySources']},policy);
}

async function assessSignIn(tx:Transaction,source:Source,payload:SignIn,policy:Policy) {
  const userId = payload.id;
  if (!userId) return;
  const {client} = tx;
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['taskcup.security-detect:sign-in:'+userId]);
  const fresh = await client.query(`INSERT INTO security_detect_signals(id,at,kind,subject,weight)
    VALUES($1,$2,'suspiciousLogin',$3,1) ON CONFLICT (id) DO NOTHING`,[source.id,source.at,'signed-in:'+userId]);
  if (!fresh.rowCount) return;
  const device = payload.browser && payload.os && (payload.browser!=='other' || payload.os!=='other')
    ? payload.browser+'/'+payload.os : null;
  const place = locate(payload.address);
  const country = place?.country ?? null;
  const asn = place?.asn===null || place?.asn===undefined ? null : String(place.asn);
  const {rows:[known]} = await client.query<Known>(`
    WITH observed AS (
      SELECT CASE WHEN $3::inet IS NULL THEN NULL
        ELSE network(set_masklen($3::inet,CASE WHEN family($3::inet)=4 THEN 24 ELSE 48 END))::text END AS network
    ), seen AS (SELECT kind,value FROM security_detect_sign_in_history WHERE user_id=$1)
    SELECT EXISTS(SELECT FROM seen) AS history,
      $2::text IS NULL OR EXISTS(SELECT FROM seen WHERE kind='device' AND value=$2) AS device,
      o.network IS NULL OR EXISTS(SELECT FROM seen WHERE kind='network' AND value=o.network) AS network,
      o.network AS observed,
      EXISTS(SELECT FROM seen WHERE kind='country') AS countries,
      $7::text IS NULL OR EXISTS(SELECT FROM seen WHERE kind='country' AND value=$7) AS country,
      EXISTS(SELECT FROM seen WHERE kind='asn') AS asns,
      $8::text IS NULL OR EXISTS(SELECT FROM seen WHERE kind='asn' AND value=$8) AS asn,
      l.at::text AS at,l.latitude,l.longitude,extract(epoch FROM $5::timestamptz-l.at)::float8/3600 AS hours,
      (SELECT coalesce(sum(weight),0)::int FROM security_detect_signals WHERE kind='suspiciousLogin' AND subject=$4
        AND at BETWEEN $5::timestamptz-make_interval(mins=>$6::integer) AND $5::timestamptz) AS failures
    FROM observed o LEFT JOIN security_detect_sign_in_locations l ON l.user_id=$1`,
  [userId,device,payload.address,'account:'+userId,source.at,policy.windowMinutes,country,asn]);
  await client.query(`INSERT INTO security_detect_sign_in_history(user_id,kind,value,last_seen_at)
    SELECT $1,kind,value,$6 FROM (VALUES ('device',$2::text),('network',$3::text),('country',$4::text),('asn',$5::text)) observed(kind,value)
    WHERE value IS NOT NULL
    ON CONFLICT (user_id,kind,value) DO UPDATE SET last_seen_at=greatest(security_detect_sign_in_history.last_seen_at,excluded.last_seen_at)`,
  [userId,device,known!.observed,country,asn,source.at]);
  if (place?.latitude!=null && place.longitude!=null) await client.query(`INSERT INTO security_detect_sign_in_locations(user_id,at,latitude,longitude)
    VALUES($1,$2,$3,$4) ON CONFLICT (user_id) DO UPDATE SET at=excluded.at,latitude=excluded.latitude,longitude=excluded.longitude
    WHERE security_detect_sign_in_locations.at<=excluded.at`,[userId,source.at,place.latitude,place.longitude]);
  // The first observed sign-in sets the baseline.
  if (!known!.history) return;
  const factors:DetectionFactor[] = [];
  if (!known!.device) factors.push('newDevice');
  if (!known!.network) factors.push('newNetwork');
  if (known!.failures>=failuresBeforeSuccess) factors.push('afterFailures');
  if (known!.countries && !known!.country) factors.push('newCountry');
  if (known!.asns && !known!.asn) factors.push('newAsn');
  if (known!.at && known!.latitude!==null && known!.longitude!==null && place?.latitude!=null && place.longitude!=null) {
    const km = distanceKm({latitude:known!.latitude,longitude:known!.longitude},{latitude:place.latitude,longitude:place.longitude});
    const hours = Math.max(Math.abs(known!.hours ?? 0),1/3600);
    if (km>=travelMinimumKm && km/hours>travelKmPerHour) factors.push('impossibleTravel');
  }
  const score = factors.reduce((sum,factor)=>sum+(weights[factor] ?? 0),0);
  if (score<alertScore) return;
  const subject = 'risk:'+userId;
  const {rows:[alert]} = await client.query<Pick<DetectionAlert,'id'|'kind'|'severity'|'status'|'version'>>(`
    INSERT INTO security_detect_alerts(created_at,kind,severity,actor_id,target_id,correlation_key,evidence)
    SELECT $1,'suspiciousLogin',$2,$3,$3,$4,jsonb_build_object('count',1,'classifications','[]'::jsonb,'factors',$5::jsonb)
    WHERE NOT EXISTS(SELECT FROM security_detect_alerts a WHERE a.kind='suspiciousLogin' AND a.correlation_key=$4
      AND a.created_at BETWEEN $1::timestamptz-make_interval(mins=>$6::integer) AND $1::timestamptz+make_interval(mins=>$6::integer))
    RETURNING id,kind,severity,status,version`,
  [source.at,score>=highScore ? 'high' : 'medium',userId,subject,JSON.stringify(factors),policy.windowMinutes]);
  if (alert) await recordAlertChange(tx,alert,userId);
}
