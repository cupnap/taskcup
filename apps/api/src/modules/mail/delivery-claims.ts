import type {PoolClient, QueryResultRow} from 'pg';
import {backfillReady} from '../../core';
import {fairQueueNextCte} from '../../core/fair-queue';

export const mailQueueHeads = 'mail_delivery_queue_heads';
export const mailQueueOwnersBackfill = 'mail.queue_owners';
export const mailDeliveryWork = 'mail.delivery';
// Deferred head refreshes applied per claim: writers leave one for each head they could not take or create.
export const mailRefreshPortion = 32;
export type MailLane = 'security'|'transactional'|'bulk';
const laneOf = (d:string) => `mail_queue_lane(${d}.notice_owner_id,${d}.digest,${d}.bulk_project_id,${d}.security_kind,${d}.verify_address)`;
const due = (column:string) => `${column}<=statement_timestamp()`;
const legacyMail = `queue_owner IS NULL AND state IN ('queued','retry') AND ${due('available_at')}`;
const lane = '(SELECT lane FROM priority)';
const turnAt = 'coalesce(due_since,ready_at)';
// The same seek finds a newly eligible scheduled head and a head already waiting for its turn.
const dueLane = (name:MailLane) => `(SELECT true FROM ${mailQueueHeads}
  WHERE lane='${name}' AND ready_at IS NOT NULL AND ${due(turnAt)}
  ORDER BY lane,${turnAt},queue_owner LIMIT 1) IS NOT NULL`;
// A lane this claim has not already found locked.
const open = (name:MailLane) => `(NOT '${name}'=ANY($3::text[]) AND ${dueLane(name)})`;
const commonTurn = {
  owners:mailQueueHeads, ownerColumn:'queue_owner', positionColumn:'turn_at', lane,
  source:`(SELECT lane,queue_owner,delivery_id,${turnAt} AS turn_at
    FROM ${mailQueueHeads} WHERE ready_at IS NOT NULL) turn`,
};
// A claim locks the owner's head row with its letter and skips rows another transaction holds,
// so it never waits on a writer while it holds the cluster-wide admission lock.
const inTurn = {join:'',columns:'turn.delivery_id',order:'turn.queue_owner',lock:'turn'};
const underQuota = 'mail_owner_under_quota(turn.lane,turn.queue_owner,$1)';
const occupied = 'mail_owner_occupied(turn.lane,turn.queue_owner,NULL)';
// Due owners take turns in FIFO order. An owner with an active lease at quota
// yields its turn to an owner with a free slot.
const preferred = fairQueueNextCte('preferred', {
  ...commonTurn, job:inTurn, ready:`${due('turn.turn_at')} AND ${underQuota}`,
});
// Borrow a spare slot when every due owner has reached quota. The least
// occupied owner borrows first, with the usual turn order breaking ties.
const borrowed = fairQueueNextCte('borrowed', {
  ...commonTurn, job:inTurn, ready:`NOT EXISTS (SELECT FROM preferred) AND ${due('turn.turn_at')}`, precedence:occupied,
});
// The chosen head's letter is locked by a writer: continue the walk in turn order.
const unlocked = `unlocked AS MATERIALIZED (
    SELECT * FROM claim_mail_unlocked_head(${lane},$1) WHERE NOT EXISTS (SELECT FROM first_job)
  )`;

const claimed = `RETURNING d.*,
    (SELECT jsonb_build_object('id',u.id,'sysadmin',u.sysadmin,'email',u.email,
       'language',localization_user_language(coalesce(u.language_preference,u.language),u.language_inherited),
       'zone',coalesce(u.time_zone,admin_site_setting_text('timeZone')))
     FROM users u WHERE u.id=d.user_id AND u.active AND NOT u.service_account) AS recipient,
    EXISTS (SELECT FROM issue_ops_mail_shares s WHERE s.delivery_id=d.id) AS "workItemShare"`;
const lease = (worker:string) => `state='preparing',attempts=d.attempts+1,
    lease_id=gen_random_uuid(),lease_until=clock_timestamp()+interval '60 seconds',claim_worker_id=${worker}`;

// Claims one letter from the first open lane, skipping the lanes in $3. claim_lane names the lane it
// tried, so a claim that found every due letter of that lane locked can try the next one.
export const mailDeliveryClaimSql = `
  WITH priority AS MATERIALIZED (
    SELECT CASE
      WHEN ${open('security')} THEN 'security'
      WHEN NOT ${open('bulk')} THEN CASE WHEN ${open('transactional')} THEN 'transactional' END
      WHEN NOT ${open('transactional')} THEN 'bulk'
      WHEN nextval('mail_delivery_priority_turn')%5=0 THEN 'bulk' ELSE 'transactional'
    END AS lane
  ), ${preferred}, ${borrowed}, head AS MATERIALIZED (
    SELECT queue_owner_id,delivery_id FROM preferred UNION ALL SELECT queue_owner_id,delivery_id FROM borrowed
  ), pinned_job AS MATERIALIZED (
    SELECT d.id,d.queue_owner,d.state,d.available_at,${laneOf('d')} AS lane FROM mail_delivery d
    WHERE d.id=(SELECT delivery_id FROM head)
    FOR UPDATE OF d SKIP LOCKED
  ), first_job AS MATERIALIZED (
    SELECT id FROM pinned_job WHERE queue_owner=(SELECT queue_owner_id FROM head)
      AND state IN ('queued','retry') AND ${due('available_at')} AND lane=${lane}
  ), ${unlocked}, behind_head AS (
    SELECT d.id FROM mail_delivery d
    WHERE NOT EXISTS (SELECT FROM first_job) AND NOT EXISTS (SELECT FROM unlocked)
      AND d.queue_owner=(SELECT queue_owner_id FROM head)
      AND d.state IN ('queued','retry') AND ${due('d.available_at')} AND ${laneOf('d')}=${lane}
      AND d.available_at<'infinity'
    ORDER BY d.available_at,d.id LIMIT 1 FOR UPDATE OF d SKIP LOCKED
  ), claimed AS (
    -- Lock the selected letter by ID. Search other heads only on contention.
    UPDATE mail_delivery d SET ${lease('$2')}
    WHERE d.id=coalesce((SELECT id FROM first_job),(SELECT delivery_id FROM unlocked),(SELECT id FROM behind_head))
    ${claimed}
  )
  SELECT priority.lane AS claim_lane,claimed.* FROM priority LEFT JOIN claimed ON true`;

// Until the background fill assigns owners, letters queued before the owner column have no head.
// The caller tries the security lane first.
export const legacyMailClaimSql = `
  UPDATE mail_delivery d SET ${lease('$1')}
  WHERE d.id=(SELECT id FROM mail_delivery WHERE ${legacyMail}
    ORDER BY available_at,id LIMIT 1 FOR UPDATE SKIP LOCKED)
  ${claimed}`;

export const mailWakeSql = 'SELECT wake_mail_delivery_heads($1)';

// Whether the dispatcher has anything to do, from indexed head state only.
export function mailQueueWorkSql() {
  return `(${dueLane('security')} OR ${dueLane('transactional')} OR ${dueLane('bulk')}
    OR (SELECT true FROM mail_delivery_head_refreshes ORDER BY id LIMIT 1) IS NOT NULL
    ${backfillReady(mailQueueOwnersBackfill) ? '' : `OR (SELECT true FROM mail_delivery WHERE ${legacyMail}
      ORDER BY available_at,id LIMIT 1) IS NOT NULL`})`;
}

export function nextMailDueSql() {
  return `least((SELECT ready_at FROM ${mailQueueHeads} WHERE ready_at IS NOT NULL AND NOT due
    ORDER BY ready_at LIMIT 1)
    ${backfillReady(mailQueueOwnersBackfill) ? '' : `, (SELECT available_at FROM mail_delivery
      WHERE queue_owner IS NULL AND state IN ('queued','retry') AND available_at<'infinity' ORDER BY available_at,id LIMIT 1)`})`;
}

export async function wakeMailHeads(connection:Pick<PoolClient,'query'>) {
  await connection.query({name:'mail-delivery-wake',text:mailWakeSql,values:[mailRefreshPortion]});
}

export async function claimMailDelivery<Job extends QueryResultRow>(connection:PoolClient,ownerQuota=2,workerId:string|null=null) {
  await wakeMailHeads(connection);
  const claim = async (tried: MailLane[]) => {
    // Replan against the current queue size. Idle polling can otherwise cache
    // sequential scans before the first large enqueue grows the tables.
    const {rows:[row]} = await connection.query<{claim_lane:MailLane|null; id:string|null}>(
      mailDeliveryClaimSql,[ownerQuota,workerId,tried],
    );
    if (!row?.id) return {lane:row?.claim_lane, job:undefined};
    const {claim_lane, ...job} = row;
    return {lane:claim_lane, job:job as unknown as Job};
  };
  const tried:MailLane[] = [];
  if (!backfillReady(mailQueueOwnersBackfill)) {
    // Security mail takes priority even when wake has just published its head.
    // If its letters are held, give the legacy backlog and the other lanes a turn.
    const security = await claim(['transactional','bulk']);
    if (security.job) return security.job;
    tried.push('security');
    const {rows:[legacy]} = await connection.query<Job>({
      name:'mail-delivery-legacy-claim',text:legacyMailClaimSql,values:[workerId],
    });
    if (legacy) return legacy;
  }
  // A lane whose due letters are all held by other transactions does not stop the others.
  for (;;) {
    const attempt = await claim(tried);
    if (attempt.job || !attempt.lane) return attempt.job;
    tried.push(attempt.lane);
  }
}
