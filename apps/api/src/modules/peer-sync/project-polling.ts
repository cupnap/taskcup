import type {PoolClient} from 'pg';
import type {ProjectSyncStatus} from '@taskcup/shared';
import type {Database} from '../../core';
import {dailyLimit,type ProjectSource} from './project-source';

const day=86_400_000,shortest=30_000;
// The calls that ask a source for its limit, made once a day by each connection.
const limitCalls=2;
type Calls=NonNullable<ProjectSource['dailyCalls']>;
// Scans: calls that read the list of issues since the last round began. Others: the rest since then, such as comments of
// changed issues. Due: a round asked for by hand.
type Polling={startedAt?:number;scans?:number;others?:number;limit?:number;account?:string|null;checkedAt?:number;degraded?:boolean;due?:true};

// Live polling takes at most half of the daily calls of an account, shared by the boards it polls. What a round costs beyond
// its scan, such as the comments of many changed issues, delays the next one until the source counts a new day at most.
export function pollInterval(calls:{scans:number;others:number;boards:number;connections:number;limit:number},untilNextDay:number) {
  const share=Math.max(1,calls.limit/2-limitCalls*calls.connections)/calls.boards,pace=(count:number)=>Math.ceil(day*count/share);
  return Math.max(shortest,pace(calls.scans),Math.min(pace(calls.scans+calls.others),untilNextDay));
}

// Counts the calls of one turn of the worker. The calls of the first transfer are not live polling, except for its scan,
// which tells what a round costs. The share of live polling already leaves out the calls that ask for the limit.
export function callMeter(siteId:string,calls:Calls|undefined) {
  let counted=0;
  return async(client:Pick<PoolClient,'query'>,kind:'scans'|'others'|'limit')=>{
    const sent=calls?.sent()??0,fresh=sent-counted;
    if (!fresh) return;
    counted=sent;
    if (kind==='limit') return;
    await client.query(`UPDATE peer_project_passes SET polling=coalesce(polling,'{}')||jsonb_build_object($2::text,
      coalesce((polling->>$2::text)::int,0)+$3::int) WHERE site_id=$1 AND ($2::text='scans' OR polling?'startedAt')`,[siteId,kind,fresh]);
  };
}

async function sharing(db:Database,siteId:string,account:string|null) {
  // Connections of one account share its limit; where the account is not known, its address tells.
  const {rows:[row]}=await db.pool.query<{boards:number;connections:number}>(`SELECT count(*)::int AS boards,count(DISTINCT s.id)::int AS connections
    FROM peer_project_passes own JOIN peer_sites mine ON mine.id=own.source_site_id
    JOIN peer_sites s ON s.provider=mine.provider JOIN peer_project_passes p ON p.source_site_id=s.id
    WHERE own.site_id=$1 AND (p.site_id=own.site_id OR p.state='running' AND
      coalesce(p.polling->>'account'=$2,s.id=mine.id OR s.base_url=mine.base_url))`,[siteId,account]);
  return row!;
}

// Boards share the daily check. After a temporary failure they retry in an hour.
async function knownLimit(db:Database,siteId:string,own:Polling,calls:Calls,now:number) {
  const fresh=({limit,checkedAt,degraded}:Polling)=>limit!==undefined && checkedAt!==undefined && now-checkedAt<(degraded?day/24:day);
  const {rows}=fresh(own)?{rows:[]}:await db.pool.query<{polling:Polling}>(`SELECT p.polling FROM peer_project_passes own
    JOIN peer_project_passes p ON p.source_site_id=own.source_site_id AND p.site_id<>own.site_id
    WHERE own.site_id=$1 AND (NOT $2 OR p.polling->>'degraded'='true') AND p.polling?'checkedAt' ORDER BY p.polling->'checkedAt' DESC LIMIT 1`,[siteId,Boolean(own.due)]);
  const {limit,account=null,checkedAt,degraded=false}=[own,...rows.map(row=>row.polling)].find(fresh)??{...await calls.limit(),checkedAt:now};
  return {limit:limit!,account,checkedAt:checkedAt!,degraded};
}

// Whether the next round has to wait. The pass keeps its usual turns meanwhile, which take up Taskcup edits and other work
// that has become due, without a call to the source.
export async function nextRoundWaits(db:Database,pass:{siteId:string;lease:string},calls:Calls) {
  const {rows:[row]}=await db.pool.query<{polling:Polling|null}>('SELECT polling FROM peer_project_passes WHERE site_id=$1',[pass.siteId]);
  const state=row?.polling??{},now=Date.now();
  const known=await knownLimit(db,pass.siteId,state,calls,now);
  const nextDay=new Date(now).setUTCHours(24,0,0,0);
  const interval=pollInterval({scans:state.scans??0,others:state.others??0,limit:known.limit,
    ...await sharing(db,pass.siteId,known.account)},nextDay-now);
  const startedAt=state.startedAt??now,waits=!state.due && startedAt+interval>now;
  const next={...known,interval,...waits?{startedAt}:{startedAt:now,scans:0,others:0}};
  await db.pool.query(`UPDATE peer_project_passes SET polling=coalesce(polling,'{}')-'due'||$3::jsonb,
    lease=CASE WHEN $4::boolean THEN NULL ELSE lease END,lease_until=CASE WHEN $4 THEN NULL ELSE lease_until END,
    ready_at=CASE WHEN $4 THEN least(next_audience_at,clock_timestamp()+least($5::float8,$6::float8)*interval '1 millisecond') ELSE ready_at END
    WHERE site_id=$1 AND lease=$2`,[pass.siteId,pass.lease,JSON.stringify(next),waits,startedAt+interval-now,shortest]);
  return waits;
}

// A pass resumed by hand reads its source at once and learns the limit of a new plan.
export const roundByHand=`(CASE WHEN polling->>'degraded'='true' THEN polling ELSE polling-'checkedAt' END)||'{"due":true}'`;

export type PollingRow={interval:number|null;pausedUntil:Date|null};
export const pollingColumns=`(p.polling->>'interval')::float8 AS interval,
  CASE WHEN p.state='running' AND p.last_problem='${dailyLimit}' AND p.ready_at>statement_timestamp() THEN p.ready_at END AS "pausedUntil"`;
export const refreshStatus=({interval,pausedUntil}:PollingRow):NonNullable<ProjectSyncStatus['pass']>['refresh']=>
  interval===null && !pausedUntil?undefined:{...interval!==null&&{everySeconds:Math.ceil(interval/1000)},...pausedUntil&&{pausedUntil:pausedUntil.toISOString()}};
