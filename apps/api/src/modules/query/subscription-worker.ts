import {Inject, Injectable, Logger} from '@nestjs/common';
import {filterSubscriptionScheduleSchema, type FilterSubscriptionPauseReason} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService, ApiError, Database, permissionGroupMembersSql, type Transaction} from '../../core';
import {takeFairQueueTurn} from '../../core/fair-queue';
import {Retention} from '../../core/retention';
import {admittedAccount} from '../../core/selectable-people';
import {TransferWorker} from '../../core/transfer-worker';
import {SavedFilters} from './saved';
import {minSubscriptionIntervalMs, nextSubscriptionRun} from './subscription-schedule';
import {filterSubscriptionSettings} from './subscription-settings';
import {pauseSubscriptions, queueSubscriptionRun, subscriptionActor, subscriptionGroupAllowed, subscriptionMailTemplate,
  subscriptionSchedule, subscriptionWork} from './subscriptions';

const turns = 'query_filter_subscription_turns';
const inFlight = "d.state IN ('queued','retry','preparing','sending')";
// Match the active-owner index order so an empty quota check skips retained history.
const ownerPending = (owner:string, quota:string) => `SELECT count(*)::int FROM (
  SELECT FROM mail_delivery d WHERE d.notice_owner_id=${owner} AND ${inFlight}
  ORDER BY d.state,d.id LIMIT ${quota}
) pending`;
const due = 's.next_run_at<=statement_timestamp()';
const batchSize = 16;

type SubscriptionTarget = {subscription_id:string; filter_id:string; group_id:string|null};
type DueSubscription = SubscriptionTarget & {version:number; schedule:unknown; at:Date; last_run_at:Date|null};
type Fanout = SubscriptionTarget & {
  run_id:string; delivered_through:string|null; version:number; run_version:number;
};

@Injectable()
export class FilterSubscriptionWorker extends TransferWorker {
  constructor(@Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(SavedFilters) private readonly filters:SavedFilters) {
    super({busyMs:5,idleMs:250,maxIdleMs:5000,retryMs:1500,wakeOn:{db,queue:subscriptionWork}});
  }

  protected transferFailed() {
    Logger.warn('Could not process a filter subscription batch',FilterSubscriptionWorker.name);
  }

  protected async transferBatch() {
    const {rows:[work]} = await this.db.pool.query<{waitMs:number|null; pending:boolean}>(`
      SELECT (
        SELECT greatest(0,ceil(extract(epoch FROM next_run_at-statement_timestamp())*1000))::double precision
        FROM query_filter_subscriptions WHERE next_run_at IS NOT NULL ORDER BY next_run_at LIMIT 1
      ) AS "waitMs",
        EXISTS (SELECT FROM query_filter_subscription_runs WHERE NOT fanout_complete) AS pending`);
    if (!work || this.transferSignal.aborted) return false;
    // A partial fanout may be waiting for SMTP to free its owner's quota.
    if (work.pending) this.limitIdle(0);
    else if (work.waitMs!==null) this.limitIdle(work.waitMs);
    const scheduled = work.waitMs===0 && await this.scheduleRun();
    if (this.transferSignal.aborted) return scheduled;
    const expanded = (work.pending || scheduled) && await this.fanoutRun();
    return scheduled || expanded;
  }

  private scheduleRun() {
    return this.db.transaction(async tx => {
      const {client} = tx;
      const owner = await takeFairQueueTurn(client,turns,'schedule',`
        SELECT FROM query_filter_subscriptions s WHERE s.owner_id=turn.owner_id AND ${due}`);
      if (!owner) return false;
      await this.access.lockPermissionChanges(client,'shared');
      const {rows:[sub]} = await client.query<DueSubscription>(`
        SELECT s.id AS subscription_id,s.filter_id,s.group_id,s.version,s.schedule,s.last_run_at,statement_timestamp() AS at
        FROM query_filter_subscriptions s WHERE s.owner_id=$1 AND ${due}
        ORDER BY s.next_run_at,s.id LIMIT 1 FOR UPDATE OF s SKIP LOCKED`,[owner]);
      if (!sub) return false;
      const reason = await this.pauseReason(client,owner,sub);
      if (reason) {
        await this.pause(tx,sub,reason);
        return true;
      }
      const schedule = filterSubscriptionScheduleSchema.safeParse(sub.schedule);
      if (!schedule.success) {
        await this.pause(tx,sub,'invalid-schedule');
        return true;
      }
      const gap = sub.group_id ? (await filterSubscriptionSettings(client,true)).minIntervalMinutes : 0;
      let next:Date|null;
      const canSend = !gap || !sub.last_run_at || +sub.at>=+sub.last_run_at+minSubscriptionIntervalMs(gap);
      try {
        const parsed = await subscriptionSchedule(client,owner,schedule.data);
        next = nextSubscriptionRun(parsed,sub.at,canSend ? sub.at : sub.last_run_at,gap);
      } catch (error) {
        if (!(error instanceof ApiError) || error.getStatus()!==400) throw error;
        await this.pause(tx,sub,'invalid-schedule');
        return true;
      }
      if (canSend) await queueSubscriptionRun(client,sub.subscription_id,sub.version,{scheduled:true,minIntervalMinutes:gap});
      await client.query('UPDATE query_filter_subscriptions SET next_run_at=$2 WHERE id=$1',[sub.subscription_id,next]);
      return true;
    });
  }

  private fanoutRun() {
    return this.db.transaction(async tx => {
      const {client} = tx;
      const {mailQueueLimits} = await import('../mail');
      const {subscriptionPending:quota} = await mailQueueLimits(client);
      const owner = await takeFairQueueTurn(client,turns,'fanout',`
        SELECT FROM query_filter_subscriptions s JOIN query_filter_subscription_runs r ON r.subscription_id=s.id
        WHERE s.owner_id=turn.owner_id AND NOT r.fanout_complete
          AND (${ownerPending('turn.owner_id','$2')})<$2`,[quota]);
      if (!owner) return false;
      // Access changes take an exclusive lock. Use the same order as REST mutations
      // before locking a subscription and hold it only for this database batch.
      await this.access.lockPermissionChanges(client,'shared');
      const {rows:[run]} = await client.query<Fanout>(`
        SELECT r.id AS run_id,s.id AS subscription_id,s.filter_id,s.group_id,r.delivered_through,s.version,r.version AS run_version
        FROM query_filter_subscriptions s JOIN query_filter_subscription_runs r ON r.subscription_id=s.id
        WHERE s.owner_id=$1 AND NOT r.fanout_complete
        ORDER BY r.requested_at,r.id LIMIT 1 FOR UPDATE OF s SKIP LOCKED`,[owner]);
      if (!run) return false;
      if (run.version!==run.run_version) {
        await client.query('UPDATE query_filter_subscription_runs SET fanout_complete=true WHERE id=$1',[run.run_id]);
        return true;
      }

      const reason = await this.pauseReason(client,owner,run);
      if (reason) {
        await this.pause(tx,run,reason);
        return true;
      }
      const {rows:[usage]} = await client.query<{pending:number}>(
        `SELECT (${ownerPending('$1','$2')}) AS pending`,[owner,quota]);
      const size = Math.min(batchSize,quota-usage!.pending);
      if (size<1) return false;
      const source = run.group_id ? permissionGroupMembersSql('$1') : 'SELECT $1::uuid AS user_id';
      const {rows:recipients} = await client.query<{id:string}>(`
        SELECT u.id FROM (${source}) candidate JOIN users u ON u.id=candidate.user_id
        JOIN mail_verified_addresses v ON v.user_id=u.id AND v.email=u.email
        WHERE ($2::uuid IS NULL OR candidate.user_id>$2) AND ${admittedAccount('u')} AND NOT u.service_account
          AND ($4::uuid IS NULL OR NOT EXISTS (
            SELECT FROM query_filter_subscription_opt_outs o WHERE o.subscription_id=$4 AND o.user_id=u.id))
        ORDER BY candidate.user_id LIMIT $3`,[run.group_id??owner,run.delivered_through,size+1,run.group_id ? run.subscription_id : null]);
      const batch = recipients.slice(0,size);
      if (batch.length) {
        const {enqueueMailNotice} = await import('../mail');
        for (const recipient of batch)
          await enqueueMailNotice(client,subscriptionMailTemplate,run.run_id,recipient.id,owner);
      }
      await client.query(`UPDATE query_filter_subscription_runs
        SET delivered_through=$2,fanout_complete=$3 WHERE id=$1`,
      [run.run_id,batch.at(-1)?.id??run.delivered_through,recipients.length<=size]);
      return true;
    });
  }

  private async pause(tx:Transaction,target:SubscriptionTarget,reason:FilterSubscriptionPauseReason) {
    await pauseSubscriptions(tx.client,reason,{ids:[target.subscription_id]});
    tx.publish({type:'query.filter-subscriptions.changed',payload:{
      filterId:target.filter_id,subscriptionId:target.subscription_id,operation:'paused',
    }});
  }

  private async pauseReason(client:PoolClient,ownerId:string,target:SubscriptionTarget):Promise<FilterSubscriptionPauseReason|undefined> {
    const owner = await subscriptionActor(client,ownerId);
    if (!owner || !await this.access.can(owner,'query.search',{},client,'read')) return 'filter-access';
    try {
      await this.filters.find(owner,target.filter_id,client);
    } catch (error) {
      if (error instanceof ApiError && error.getStatus()===404) return 'filter-access';
      throw error;
    }
    if (target.group_id && !await subscriptionGroupAllowed(this.access,owner,target.group_id,client)) return 'recipient-access';
  }
}

@Injectable()
export class FilterSubscriptionRunRetention extends Retention {
  constructor(@Inject(Database) private readonly db:Database) { super(); }

  async purge() {
    const {rowCount} = await this.db.pool.query(`
      DELETE FROM query_filter_subscription_runs r USING (
        SELECT run.id FROM query_filter_subscription_runs run
        WHERE run.fanout_complete AND run.requested_at<statement_timestamp()-interval '90 days'
          AND NOT EXISTS (
            SELECT FROM mail_delivery d WHERE d.notice_template='${subscriptionMailTemplate}'
              AND d.notice_reference=run.id::text
          )
        ORDER BY run.requested_at,run.id LIMIT 1000 FOR UPDATE OF run SKIP LOCKED
      ) expired WHERE r.id=expired.id`);
    return rowCount;
  }
}
