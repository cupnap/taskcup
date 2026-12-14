import {forwardRef, Inject, Injectable} from '@nestjs/common';
import {isDeepStrictEqual} from 'node:util';
import type {Actor, DomainEvent, FilterSubscription, FilterSubscriptionInput, FilterSubscriptionRecipient,
  FilterSubscriptionPauseReason, FilterSubscriptionSchedule, FilterSubscriptionUpdate, OwnedFilterSubscription, ReceivedFilterSubscription} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService, ApiError, Database, permissionGroupMembersSql, resourceNotFound, wakeWorkOnCommit, type Transaction} from '../../core';
import {queryPage} from '../../core/pagination';
import {admittedAccount} from '../../core/selectable-people';
import {requireLiveMutationToken} from '../../core/token-admission';
import {readableFilterSharing, SavedFilters} from './saved';
import {minSubscriptionIntervalMs, nextSubscriptionRun} from './subscription-schedule';
import {filterSubscriptionSettings} from './subscription-settings';

type Connection = Pick<PoolClient,'query'>;
type Operation = Extract<DomainEvent,{type:'query.filter-subscriptions.changed'}>['payload']['operation'];
type Row = Omit<FilterSubscription,'nextRunAt'|'lastRunAt'> & {nextRunAt:Date|null;lastRunAt:Date|null};
const columns = `s.id,s.version,s.schedule,s.only_when_results AS "onlyWhenResults",
  s.pause_reason AS "pauseReason",s.next_run_at AS "nextRunAt",s.last_run_at AS "lastRunAt",g.name AS "groupName",
  CASE WHEN s.group_id IS NULL THEN '{"kind":"personal"}'::jsonb ELSE jsonb_build_object('kind','group','id',s.group_id) END AS recipient`;
const forbidden = () => new ApiError(403,'FORBIDDEN','Permission denied');
const subscriptionGroupAction = 'permission-directory.subscriptions.manage';
export const subscriptionMailTemplate = 'query.filter-subscription';
export const subscriptionWork = 'query_filter_subscriptions';

function format<T extends Row>(row:T) {
  return {...row,nextRunAt:row.nextRunAt?.toISOString()??null,lastRunAt:row.lastRunAt?.toISOString()??null};
}

function hideFilter<T extends Row>(row:T):T {
  return {...row,groupName:null,pauseReason:row.pauseReason??'filter-access',nextRunAt:null};
}

function versionMatches(row: Row, version: number) {
  if (row.version !== version) throw new ApiError(409,'FILTER_SUBSCRIPTION_CHANGED','The subscription has changed. Reload it and try again.');
}

function requireUnscoped(actor:Actor) {
  if (actor.token?.oauthClientId || actor.token?.pluginInstallationId || actor.readProjectId) throw forbidden();
}

export async function subscriptionActor(client:Connection,id:string) {
  const {rows:[actor]} = await client.query<Actor>(`SELECT u.id,u.sysadmin,localization_user_language(coalesce(u.language_preference,u.language),u.language_inherited) AS language,'' AS "sessionId",
    EXISTS (SELECT FROM policy_guests guest WHERE guest.user_id=u.id) AS guest
    FROM users u WHERE u.id=$1 AND ${admittedAccount('u')} AND NOT u.service_account`,[id]);
  return actor;
}

async function groupSubscriptionGrant(access:AccessService,actor:Actor,client:Connection) {
  return !actor.guest && await access.can(actor,subscriptionGroupAction,{},client);
}

export async function subscriptionGroupAllowed(access:AccessService,actor:Actor,groupId:string,client:Connection) {
  if (!await groupSubscriptionGrant(access,actor,client)) return false;
  return !!(await client.query(`SELECT FROM (${permissionGroupMembersSql('$1')}) m WHERE user_id=$2`,[groupId,actor.id])).rowCount;
}

async function requireRecipient(access:AccessService, actor:Actor, recipient:FilterSubscriptionRecipient, client:PoolClient) {
  if (recipient.kind === 'personal') return;
  if (actor.guest || !await access.can(actor,subscriptionGroupAction,{},client,'write')) throw forbidden();
  if (!(await client.query(`SELECT g.id FROM permission_groups g WHERE g.id=$1
      AND $2 IN (${permissionGroupMembersSql('g.id')}) FOR KEY SHARE OF g`,[recipient.id,actor.id])).rowCount)
    throw resourceNotFound();
}

export async function subscriptionSchedule(client:Connection,ownerId:string,schedule:FilterSubscriptionSchedule) {
  if (schedule.kind !== 'interval' || schedule.timeZone) return schedule;
  const {rows:[profile]} = await client.query<{zone:string}>(
    `SELECT coalesce(time_zone,admin_site_setting_text('timeZone'),'UTC') AS zone FROM users WHERE id=$1`,[ownerId]);
  return {...schedule,timeZone:profile!.zone};
}

type PauseScope = {ids:string[]}|{filterId:string;owners:string[]}|{filterId:string;exceptOwner:string};

export async function pauseSubscriptions(client:Connection,reason:FilterSubscriptionPauseReason,scope:PauseScope) {
  const target = 'ids' in scope ? {sql:'id=ANY($2::uuid[])',values:[scope.ids]}
    : 'owners' in scope ? {sql:'filter_id=$2 AND owner_id=ANY($3::uuid[])',values:[scope.filterId,scope.owners]}
    : {sql:'filter_id=$2 AND owner_id<>$3',values:[scope.filterId,scope.exceptOwner]};
  const canPause = reason==='unsubscribed' ? 'pause_reason IS DISTINCT FROM $1' : 'pause_reason IS NULL';
  const {rowCount} = await client.query(`WITH paused AS (
    UPDATE query_filter_subscriptions SET pause_reason=$1,next_run_at=NULL,version=version+1
    WHERE ${canPause} AND ${target.sql} RETURNING id
  ), cancelled AS (
    UPDATE query_filter_subscription_runs r SET fanout_complete=true
    FROM paused WHERE r.subscription_id=paused.id AND NOT r.fanout_complete
  ) SELECT id FROM paused`,[reason,...target.values]);
  return rowCount;
}

export async function pauseUnsharedSubscriptions(client:PoolClient,filters:SavedFilters,filterId:string) {
  const {rows:[privateFilter]} = await client.query<{owner_id:string}>(`
    SELECT owner_id FROM query_saved_filters f WHERE id=$1 AND share_kind='private'
      AND NOT EXISTS (SELECT FROM query_filter_grants g WHERE g.filter_id=f.id)`,[filterId]);
  if (privateFilter) {
    await pauseSubscriptions(client,'filter-access',{filterId,exceptOwner:privateFilter.owner_id});
    return;
  }
  const {rows:owners} = await client.query<{id:string;sysadmin:boolean;guest:boolean}>(`
    SELECT DISTINCT u.id,u.sysadmin,EXISTS (SELECT FROM policy_guests guest WHERE guest.user_id=u.id) AS guest
    FROM query_filter_subscriptions s JOIN users u ON u.id=s.owner_id
    WHERE s.filter_id=$1 AND s.pause_reason IS NULL`,[filterId]);
  const hidden = [];
  for (const owner of owners)
    if (!await findSubscriptionFilter(filters,{...owner,sessionId:''},filterId,client,false)) hidden.push(owner.id);
  if (hidden.length) await pauseSubscriptions(client,'filter-access',{filterId,owners:hidden});
}

async function findSubscriptionFilter(filters:SavedFilters,actor:Actor,filterId:string,client:Connection,lock:boolean) {
  try { return await filters.find(actor,filterId,client,lock?'share':false); }
  catch (error) { if (error instanceof ApiError && error.getStatus()===404) return; throw error; }
}

async function groupPolicy(client:PoolClient,ownerId:string,schedule:FilterSubscriptionSchedule,adding:boolean,checkSchedule:boolean) {
  if (adding) await client.query(
    `SELECT pg_advisory_xact_lock(hashtextextended('query.group-subscriptions:'||$1::uuid::text,0))`,[ownerId]);
  const settings = await filterSubscriptionSettings(client,true);
  if (checkSchedule && schedule.kind==='interval' && schedule.minutes<settings.minIntervalMinutes)
    throw new ApiError(400,'FILTER_SUBSCRIPTION_INTERVAL','The interval is shorter than the allowed group subscription interval');
  if (adding && ((await client.query(`SELECT FROM query_filter_subscriptions
      WHERE owner_id=$1 AND group_id IS NOT NULL LIMIT $2`,[ownerId,settings.maxPerOwner])).rowCount??0)>=settings.maxPerOwner)
    throw new ApiError(409,'FILTER_SUBSCRIPTION_GROUP_LIMIT','The group subscription limit has been reached');
  return settings.minIntervalMinutes;
}

export async function registerSubscriptionOwner(client: Connection, ownerId: string) {
  await client.query(`INSERT INTO query_filter_subscription_turns(lane,owner_id)
    VALUES ('schedule',$1),('fanout',$1) ON CONFLICT DO NOTHING`,[ownerId]);
}

async function lockSubscriber(client:Connection, filterId:string, actorId:string) {
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('query.subscription:'||$1::uuid::text||':'||$2::uuid::text,0))`,[filterId,actorId]);
}

async function updateLegacyFlag(client:Connection,filterId:string,actorId:string) {
  await client.query(`INSERT INTO query_filter_preferences(filter_id,user_id,subscribed)
    SELECT $1,$2,EXISTS (SELECT FROM query_filter_subscriptions WHERE filter_id=$1 AND owner_id=$2 AND group_id IS NULL)
    ON CONFLICT(filter_id,user_id) DO UPDATE SET subscribed=excluded.subscribed`,[filterId,actorId]);
}

export function publishSubscriptionChange(tx:Transaction,filterId:string,subscriptionId:string,operation:Operation) {
  tx.publish({type:'query.filter-subscriptions.changed',payload:{filterId,subscriptionId,operation}});
  wakeWorkOnCommit(tx.client,subscriptionWork);
}

export async function toggleLegacySubscription(tx:Transaction,actor:Actor,filterId:string,subscribed:boolean) {
  requireUnscoped(actor);
  const {client} = tx;
  if (!await subscriptionActor(client,actor.id)) throw forbidden();
  await lockSubscriber(client,filterId,actor.id);
  if (subscribed) {
    const {rows:[profile]} = await client.query<{zone:string}>(`SELECT coalesce(time_zone,admin_site_setting_text('timeZone'),'UTC') AS zone
      FROM users WHERE id=$1`,[actor.id]);
    const schedule:FilterSubscriptionSchedule = {kind:'daily',time:'08:00',timeZone:profile!.zone};
    const {rows:[row]} = await client.query<{id:string}>(`INSERT INTO query_filter_subscriptions(filter_id,owner_id,schedule,only_when_results,next_run_at)
      SELECT $1,$2,$3,true,$4 WHERE NOT EXISTS (
        SELECT FROM query_filter_subscriptions WHERE filter_id=$1 AND owner_id=$2 AND group_id IS NULL
      ) RETURNING id`,[filterId,actor.id,schedule,nextSubscriptionRun(schedule,new Date())]);
    if (row) {
      await registerSubscriptionOwner(client,actor.id);
      publishSubscriptionChange(tx,filterId,row.id,'created');
    }
  } else {
    const {rowCount} = await client.query(`DELETE FROM query_filter_subscriptions
      WHERE filter_id=$1 AND owner_id=$2 AND group_id IS NULL`,[filterId,actor.id]);
    if (rowCount) tx.publish({type:'query.filters.changed',payload:{filterId,operation:'updated'}});
  }
  await updateLegacyFlag(client,filterId,actor.id);
}

// The caller holds the subscription row lock. A busy mailbox queue coalesces
// repeated runs so an outage cannot accumulate one digest for every missed slot.
export async function queueSubscriptionRun(client:Connection,id:string,version:number,options:{
  scheduled?:boolean; minIntervalMinutes?:number; lastRunAt?:Date|null;
} = {}) {
  const gap = minSubscriptionIntervalMs(options.minIntervalMinutes)/1000;
  const {rows:[busy]} = await client.query<{id:string}>(`
    SELECT r.id FROM query_filter_subscription_runs r WHERE r.subscription_id=$1 AND r.version=$2 AND (
      NOT r.fanout_complete OR ($4 AND r.requested_at>statement_timestamp()-$3*interval '1 second') OR EXISTS (
        SELECT FROM mail_delivery d WHERE d.notice_template='query.filter-subscription' AND d.notice_reference=r.id::text
          AND d.state IN ('queued','retry','preparing','sending')
      )
    ) ORDER BY r.requested_at DESC,r.id LIMIT 1`,[id,version,gap,!options.scheduled]);
  if (busy) return {runId:busy.id,created:false};
  const previous = !options.scheduled && options.minIntervalMinutes ? options.lastRunAt : null;
  const {rows:[run]} = await client.query<{id:string;requested_at:Date}>(`
    INSERT INTO query_filter_subscription_runs(subscription_id,version) SELECT $1,$2
    WHERE $3::timestamptz IS NULL OR statement_timestamp()>=$3+$4*interval '1 second'
    RETURNING id,requested_at`,[id,version,previous,gap]);
  if (!run) throw new ApiError(409,'FILTER_SUBSCRIPTION_FREQUENCY','Wait until the minimum group subscription interval has passed');
  await client.query('UPDATE query_filter_subscriptions SET last_run_at=$2 WHERE id=$1',[id,run.requested_at]);
  return {runId:run.id,created:true};
}

@Injectable()
export class FilterSubscriptions {
  constructor(@Inject(Database) private readonly db:Database, @Inject(AccessService) private readonly access:AccessService,
    @Inject(forwardRef(() => SavedFilters)) private readonly filters:SavedFilters) {}

  private async presentOwned<T extends Row>(actor:Actor,client:Connection,rows:T[]) {
    // The group name is joined only for members. Check the owner's global grant
    // once per page, independent of the token used to read the subscriptions.
    const needsGrant = rows.some(row=>!row.pauseReason && row.recipient.kind==='group' && row.groupName!==null);
    const allowed = needsGrant && await groupSubscriptionGrant(this.access,{...actor,token:undefined},client);
    return rows.map(row=>format(!row.pauseReason && row.recipient.kind==='group' && (!allowed || row.groupName===null)
      ? {...row,pauseReason:'recipient-access',nextRunAt:null}
      : row));
  }

  async list(actor:Actor, filterId:string, page:{limit:number;cursor?:string}) {
    return this.db.transaction(async ({client}) => {
      await this.access.lockPermissionChanges(client,'shared');
      requireUnscoped(actor);
      const filter = await findSubscriptionFilter(this.filters,actor,filterId,client,false);
      if (!filter) {
        if (!(await client.query('SELECT FROM query_filter_subscriptions WHERE filter_id=$1 AND owner_id=$2 LIMIT 1',
          [filterId,actor.id])).rowCount) throw resourceNotFound();
      }
      const result = await queryPage<Row>(this.db,{
        sql:`SELECT ${columns} FROM query_filter_subscriptions s LEFT JOIN permission_groups g
          ON g.id=s.group_id AND $2 IN (${permissionGroupMembersSql('g.id')})
          WHERE s.filter_id=$1 AND s.owner_id=$2`,values:[filterId,actor.id],
      },page,{keys:[],id:{column:'id'}},client);
      return {...result,items:await this.presentOwned(actor,client,filter ? result.items : result.items.map(hideFilter))};
    });
  }

  async listMine(actor:Actor,page:{limit:number;cursor?:string}) {
    requireUnscoped(actor);
    return this.db.transaction(async ({client}) => {
      await this.access.lockPermissionChanges(client,'shared');
      const share = readableFilterSharing(this.access,actor,'f');
      const result = await queryPage<Row & Pick<OwnedFilterSubscription,'filterId'|'filterName'>>(this.db,{
        sql:`SELECT ${columns},s.filter_id AS "filterId",f.name AS "filterName"
          FROM query_filter_subscriptions s
          LEFT JOIN query_saved_filters f ON f.id=s.filter_id AND ${share.predicate}
          LEFT JOIN permission_groups g ON g.id=s.group_id AND ${share.user} IN (${permissionGroupMembersSql('g.id')})
          WHERE s.owner_id=${share.user}`,values:share.values,
      },page,{keys:[],id:{column:'id'}},client);
      return {...result,items:await this.presentOwned(actor,client,
        result.items.map(item=>item.filterName===null ? hideFilter(item) : item))};
    });
  }

  listReceived(actor:Actor,page:{limit:number;cursor?:string}) {
    requireUnscoped(actor);
    const share = readableFilterSharing(this.access,actor,'f');
    return queryPage<ReceivedFilterSubscription>(this.db,{
      sql:`SELECT s.id,f.name AS "filterName",g.name AS "groupName",o.user_id IS NOT NULL AS "optedOut"
        FROM query_filter_subscriptions s
        JOIN query_saved_filters f ON f.id=s.filter_id
        JOIN permission_groups g ON g.id=s.group_id
        LEFT JOIN query_filter_subscription_opt_outs o ON o.subscription_id=s.id AND o.user_id=${share.user}
        WHERE ${share.predicate} AND (s.pause_reason IS NULL OR o.user_id IS NOT NULL)
          AND ${share.user} IN (${permissionGroupMembersSql('s.group_id')})`,values:share.values,
    },page,{keys:[],id:{column:'id'}});
  }

  setGroupOptOut(actor:Actor,id:string,optedOut:boolean) {
    requireUnscoped(actor);
    return this.db.transaction(async ({client}) => {
      await this.access.lockPermissionChanges(client,'shared');
      if (!await this.access.can(actor,'query.subscriptions.write',{},client,'write') || !await subscriptionActor(client,actor.id))
        throw forbidden();
      const membership = permissionGroupMembersSql('s.group_id');
      const {rows:[target]} = await client.query<{filter_id:string}>(`
        SELECT s.filter_id FROM query_filter_subscriptions s
        WHERE s.id=$1 AND $2 IN (${membership})`,[id,actor.id]);
      if (!target || !await findSubscriptionFilter(this.filters,actor,target.filter_id,client,true)) throw resourceNotFound();
      await requireLiveMutationToken(client,actor);
      if (!(await client.query(`SELECT FROM query_filter_subscriptions s
        WHERE s.id=$1 AND $2 IN (${membership}) FOR UPDATE OF s`,[id,actor.id])).rowCount) throw resourceNotFound();
      await client.query(optedOut
        ? 'INSERT INTO query_filter_subscription_opt_outs(subscription_id,user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING'
        : 'DELETE FROM query_filter_subscription_opt_outs WHERE subscription_id=$1 AND user_id=$2',[id,actor.id]);
    });
  }

  async detail(actor:Actor,filterId:string,id:string) {
    requireUnscoped(actor);
    return this.db.transaction(async ({client}) => {
      await this.access.lockPermissionChanges(client,'shared');
      const owned = await this.find(client,actor,filterId,id);
      const filter = await findSubscriptionFilter(this.filters,actor,filterId,client,false);
      const [item] = await this.presentOwned(actor,client,[filter ? owned : hideFilter(owned)]);
      return item!;
    });
  }

  create(actor:Actor,filterId:string,input:FilterSubscriptionInput) {
    return this.mutate(actor,filterId,async tx => {
      const {client} = tx;
      await requireRecipient(this.access,actor,input.recipient,client);
      const schedule = await subscriptionSchedule(client,actor.id,input.schedule);
      const gap = input.recipient.kind==='group' ? await groupPolicy(client,actor.id,schedule,true,true) : 0;
      const next = nextSubscriptionRun(schedule,new Date(),null,gap);
      if (!next) throw new ApiError(400,'INVALID_INPUT','The schedule has no future runs');
      const {rows:[row]} = await client.query<{id:string}>(`INSERT INTO query_filter_subscriptions
        (filter_id,owner_id,group_id,schedule,only_when_results,next_run_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [filterId,actor.id,input.recipient.kind==='group'?input.recipient.id:null,schedule,input.onlyWhenResults,next]);
      await registerSubscriptionOwner(client,actor.id);
      await updateLegacyFlag(client,filterId,actor.id);
      publishSubscriptionChange(tx,filterId,row!.id,'created');
      return format(await this.find(client,actor,filterId,row!.id));
    });
  }

  update(actor:Actor,filterId:string,id:string,patch:FilterSubscriptionUpdate) {
    return this.mutate(actor,filterId,async tx => {
      const {client} = tx;
      const old = await this.find(client,actor,filterId,id,true);
      versionMatches(old,patch.version);
      const recipient = patch.recipient ?? old.recipient;
      await requireRecipient(this.access,actor,recipient,client);
      const schedule = await subscriptionSchedule(client,actor.id,patch.schedule??old.schedule);
      const scheduleChanged = !isDeepStrictEqual(schedule,old.schedule);
      const recipientChanged = !isDeepStrictEqual(recipient,old.recipient);
      const gap = recipient.kind==='group'
        ? await groupPolicy(client,actor.id,schedule,old.recipient.kind!=='group',scheduleChanged||recipientChanged) : 0;
      const onlyWhenResults = patch.onlyWhenResults ?? old.onlyWhenResults;
      if (!scheduleChanged && !recipientChanged && onlyWhenResults===old.onlyWhenResults) return format(old);
      const recalculate = !old.pauseReason && (scheduleChanged || recipientChanged);
      const next = recalculate ? nextSubscriptionRun(schedule,new Date(),old.lastRunAt,gap) : old.nextRunAt;
      if (recalculate && !next) throw new ApiError(400,'INVALID_INPUT','The schedule has no future runs');
      await client.query(`UPDATE query_filter_subscriptions SET group_id=$2,schedule=$3,only_when_results=$4,
        next_run_at=$5,version=version+1 WHERE id=$1`,
      [id,recipient.kind==='group'?recipient.id:null,schedule,onlyWhenResults,next]);
      await client.query('UPDATE query_filter_subscription_runs SET fanout_complete=true WHERE subscription_id=$1 AND NOT fanout_complete',[id]);
      await updateLegacyFlag(client,filterId,actor.id);
      publishSubscriptionChange(tx,filterId,id,'updated');
      return format(await this.find(client,actor,filterId,id));
    });
  }

  delete(actor:Actor,filterId:string,id:string,version:number) {
    return this.mutate(actor,filterId,async tx => {
      versionMatches(await this.find(tx.client,actor,filterId,id,true),version);
      await tx.client.query('DELETE FROM query_filter_subscriptions WHERE id=$1',[id]);
      await updateLegacyFlag(tx.client,filterId,actor.id);
      publishSubscriptionChange(tx,filterId,id,'deleted');
    },false);
  }

  resume(actor:Actor,filterId:string,id:string,version:number) {
    return this.mutate(actor,filterId,async tx => {
      const {client} = tx;
      const old = await this.find(client,actor,filterId,id,true);
      versionMatches(old,version);
      if (!old.pauseReason) return format(old);
      await requireRecipient(this.access,actor,old.recipient,client);
      const schedule = await subscriptionSchedule(client,actor.id,old.schedule);
      const gap = old.recipient.kind==='group' ? await groupPolicy(client,actor.id,schedule,false,false) : 0;
      const next = nextSubscriptionRun(schedule,new Date(),old.lastRunAt,gap);
      if (!next) throw new ApiError(400,'INVALID_INPUT','The schedule has no future runs');
      await client.query(`UPDATE query_filter_subscriptions SET pause_reason=NULL,next_run_at=$2,schedule=$3,
        version=version+1 WHERE id=$1`,[id,next,schedule]);
      if (old.recipient.kind==='personal')
        await client.query('DELETE FROM query_filter_subscription_opt_outs WHERE subscription_id=$1 AND user_id=$2',[id,actor.id]);
      publishSubscriptionChange(tx,filterId,id,'resumed');
      return format(await this.find(client,actor,filterId,id));
    });
  }

  run(actor:Actor,filterId:string,id:string,version:number) {
    return this.mutate(actor,filterId,async tx => {
      const subscription = await this.find(tx.client,actor,filterId,id,true);
      versionMatches(subscription,version);
      if (subscription.pauseReason) throw new ApiError(409,'FILTER_SUBSCRIPTION_PAUSED','Resume the subscription before running it');
      await requireRecipient(this.access,actor,subscription.recipient,tx.client);
      const minIntervalMinutes = subscription.recipient.kind==='group'
        ? (await filterSubscriptionSettings(tx.client,true)).minIntervalMinutes : 0;
      const {runId,created} = await queueSubscriptionRun(tx.client,id,version,{minIntervalMinutes,lastRunAt:subscription.lastRunAt});
      if (created) publishSubscriptionChange(tx,filterId,id,'run-requested');
      return {runId};
    });
  }

  private async find(client:Connection,actor:Actor,filterId:string,id:string,lock=false) {
    const {rows:[row]} = await client.query<Row>(`SELECT ${columns} FROM query_filter_subscriptions s
      LEFT JOIN permission_groups g ON g.id=s.group_id AND $3 IN (${permissionGroupMembersSql('g.id')})
      WHERE s.id=$1 AND s.filter_id=$2 AND s.owner_id=$3
      ${lock?'FOR UPDATE OF s':''}`,[id,filterId,actor.id]);
    if (!row) throw resourceNotFound();
    return row;
  }

  private mutate<T>(actor:Actor,filterId:string,work:(tx:Transaction)=>Promise<T>,requireFilter=true) {
    requireUnscoped(actor);
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client,'shared');
      if (!await this.access.can(actor,'query.subscriptions.write',{},client,'write') || !await subscriptionActor(client,actor.id))
        throw forbidden();
      if (requireFilter && !await findSubscriptionFilter(this.filters,actor,filterId,client,true))
        throw resourceNotFound();
      if (!requireFilter)
        await client.query('SELECT FROM query_saved_filters WHERE id=$1 FOR SHARE',[filterId]);
      await lockSubscriber(client,filterId,actor.id);
      await requireLiveMutationToken(client,actor);
      return work(tx);
    });
  }
}
