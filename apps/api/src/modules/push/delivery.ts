import {Inject,Injectable,Logger,type OnApplicationBootstrap,type OnModuleDestroy} from '@nestjs/common';
import type {Actor} from '@taskcup/shared';
import {AccessService,ApiError,Database} from '../../core';
import {BackgroundPoll} from '../../core/background-poll';
import {fairOwnerQueue,type QueueOwnerClaim} from '../../core/fair-owner-queue';
import {siteOutbound} from '../../core/outbound';
import {SecretStore} from '../secrets';
import {pushDeviceSecret,type PushDestination} from './devices';
import {pushTopic,targetsForReceipt,type PushReceipt} from './details';
import {preferredPushKind,pushAccountJoins,pushAccountLive,siteOwnActionsMuted,type RecipientDevice} from './eligibility';
import {PushKeys} from './keys';
import {pushDeliveryWork} from './enqueue';
import {PushSettings,pushProvider} from './policy';
import {VapidAuthorization} from './vapid';
import {webPushRequest} from './web-push';

const owners = fairOwnerQueue('push_delivery_owners',30);
const backoff = [5,15,45,135,405,1200,3600];
const terminalStatuses = new Set([404,410]);
const retryStatuses = new Set([408,425,429]);
const workerCount = 4;
const primaryPollMs = 450;

type Job = PushReceipt & {id:string;expires_at:Date;attempts:number};
type Outcome = {state:'sent'|'skipped'|'failed'|'expired'} | {state:'waiting';retryIn:number};
type CurrentDevice = RecipientDevice & Actor;

function retryAfter(value:string|string[]|undefined) {
  if (typeof value!=='string') return 0;
  if (/^\d{1,12}$/.test(value)) return Number(value);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.ceil((date-Date.now())/1000) : 0;
}

function retry(job:Job,requested=0):Outcome {
  const seconds = backoff[Math.min(job.attempts-1,backoff.length-1)]!;
  const retryIn = Math.max(seconds,requested);
  return Date.now()+retryIn*1000>=job.expires_at.getTime()
    ? {state:'failed'} : {state:'waiting',retryIn};
}

@Injectable()
export class PushDelivery implements OnApplicationBootstrap,OnModuleDestroy {
  private readonly abort = new AbortController();
  private readonly logger = new Logger(PushDelivery.name);
  private readonly outbound:ReturnType<typeof siteOutbound>;
  private readonly vapid:VapidAuthorization;
  private readonly workers:BackgroundPoll[];
  private unwatch?:()=>void;

  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService,
    @Inject(SecretStore) private readonly secrets:SecretStore,@Inject(PushKeys) private readonly keys:PushKeys,
    @Inject(PushSettings) private readonly settings:PushSettings) {
    this.outbound = siteOutbound(db.pool,{publicOnly:process.env.PUSH_TEST_PROVIDER!=='push-fixture:9443'});
    this.vapid = new VapidAuthorization(db,secrets);
    this.workers = Array.from({length:workerCount},(_,lane) => new BackgroundPoll(() => this.tick(lane), {
      idle:{initialMs:lane===0 ? primaryPollMs : 1000,maxMs:5000},
      onError:() => {
        this.logger.warn('Web Push delivery could not complete its queue turn');
        return 1000;
      },
    }));
  }

  onApplicationBootstrap() {
    this.unwatch = this.db.onWork(pushDeliveryWork, () => this.workers.forEach(worker => worker.wake()));
    this.workers.forEach(worker => worker.start());
  }

  async onModuleDestroy() {
    this.abort.abort();
    this.unwatch?.();
    await Promise.all(this.workers.map(worker => worker.stop()));
  }

  private async tick(lane:number) {
    if (await this.processOne()) return 0;
    if (lane!==0) return 'idle' as const;
    // The primary lane tracks retries and expired leases for the whole queue.
    const {rows:[next]} = await this.db.pool.query<{waitMs:number|null}>(`
      SELECT ceil((extract(epoch FROM min(greatest(ready_at,lease_until)))
        -extract(epoch FROM statement_timestamp()))*1000)::float8 AS "waitMs"
      FROM push_delivery_owners WHERE ready_at<>'infinity'`);
    if (next!.waitMs===null) return 'idle' as const;
    return next!.waitMs>0 ? {idleUntil:next!.waitMs} : primaryPollMs;
  }

  async processOne() {
    const owner = await owners.claim(this.db.pool);
    if (!owner) return false;
    const {rows:[job]} = await this.db.pool.query<Job>(`
      WITH next AS (
        SELECT d.id FROM push_deliveries d JOIN push_delivery_owners o ON o.owner_id=d.owner_id
        WHERE d.owner_id=$1 AND o.lease=$2 AND o.lease_until>statement_timestamp()
          AND d.state='waiting' AND d.available_at<=statement_timestamp()
        ORDER BY d.available_at,d.id LIMIT 1 FOR UPDATE OF d
      )
      UPDATE push_deliveries d SET attempts=attempts+1 FROM next WHERE d.id=next.id
      RETURNING d.id,d.device_id,d.source_id,d.event_id,d.issue_id,d.expires_at,d.attempts`,[owner.owner_id,owner.lease]);
    const outcome = job && await this.deliver(owner,job).catch(error =>
      error instanceof ApiError && error.getStatus()===400 ? {state:'failed'} as const : retry(job));
    // A shutdown leaves the durable lease and attempt receipt in place so a
    // different replica can reclaim the turn after the lease deadline.
    if (!this.abort.signal.aborted) await this.finish(owner,job,outcome);
    return true;
  }

  private async authorized(owner:QueueOwnerClaim,job:Job) {
    return this.db.transaction(async ({client}) => {
      await this.access.lockPermissionChanges(client,'shared');
      const hit = await targetsForReceipt(client,this.access,job);
      if (!hit?.target.visible.includes(owner.owner_id)) return;
      const {target,createdAt} = hit;
      const {rows:[device]} = await client.query<CurrentDevice>(`
        SELECT d.id,d.user_id AS "ownerId",d.kinds,n.preferences,${siteOwnActionsMuted} AS "siteMuted",
          d.session_id AS "sessionId",u.sysadmin,
          localization_user_language(coalesce(u.language_preference,u.language),u.language_inherited) AS language,
          directory_actions(u) AS "directoryActions",
          EXISTS(SELECT FROM policy_guests g WHERE g.user_id=u.id) AS guest
        FROM push_devices d ${pushAccountJoins} JOIN push_delivery_owners o ON o.owner_id=d.user_id
        WHERE d.id=$1 AND o.owner_id=$2 AND o.lease=$3 AND o.lease_until>statement_timestamp() AND ${pushAccountLive}`,
      [job.device_id,owner.owner_id,owner.lease]);
      if (!device || !preferredPushKind(target,device)) return;
      const actor = {...device,id:device.ownerId};
      if (!await this.access.can(actor,'push.view',{},client,'read')) return;
      return {language:device.language??'en',topic:pushTopic(job,target),createdAt};
    });
  }

  private async deliver(owner:QueueOwnerClaim,job:Job):Promise<Outcome> {
    if (job.expires_at.getTime()<=Date.now()) return {state:'skipped'};
    const stored = await this.secrets.read(this.db.pool,pushDeviceSecret(job.device_id));
    if (!stored) return {state:'skipped'};
    const destination = JSON.parse(stored) as PushDestination;
    const policy = await this.settings.read();
    pushProvider(destination.endpoint,policy);
    const keys = await this.keys.get();
    const authorization = await this.vapid.get(destination.endpoint,keys);
    const context = await this.authorized(owner,job);
    if (!context) return {state:'skipped'};
    const expiresAt = Math.min(job.expires_at.getTime(),context.createdAt.getTime()+policy.maxAgeSeconds*1000);
    const seconds = Math.min(policy.ttlSeconds,Math.floor((expiresAt-Date.now())/1000));
    if (seconds<=0) return {state:'skipped'};
    const transportMs = Math.min(10_000,owner.lease_until.getTime()-Date.now()-1000);
    if (transportMs<=0) return retry(job);
    const signal = AbortSignal.any([this.abort.signal,AbortSignal.timeout(transportMs)]);
    const {status,headers} = await this.outbound.request(destination.endpoint,
      webPushRequest(destination,authorization,job.id,context.language,context.topic,seconds,signal));
    if (status>=200 && status<300) return {state:'sent'};
    if (terminalStatuses.has(status)) return {state:'expired'};
    if (status>=500 || retryStatuses.has(status)) return retry(job,retryAfter(headers['retry-after']));
    return {state:'failed'};
  }

  private async finish(owner:QueueOwnerClaim,job?:Job,outcome?:Outcome) {
    await this.db.transaction(async tx => {
      const {client} = tx;
      if (!await owners.owns(client,owner)) return;
      if (job && outcome?.state==='expired') {
        const {rowCount} = await client.query('DELETE FROM push_devices WHERE id=$1 AND user_id=$2',[job.device_id,owner.owner_id]);
        if (rowCount) tx.publish({type:'push.device.changed',payload:{id:job.device_id,userId:owner.owner_id,operation:'removed'}});
      } else if (job && outcome) {
        await client.query(`UPDATE push_deliveries SET state=$2,
          available_at=statement_timestamp()+$3*interval '1 second' WHERE id=$1`,
        [job.id,outcome.state,outcome.state==='waiting' ? outcome.retryIn : 0]);
      }
      await client.query(`UPDATE push_delivery_owners o SET lease=NULL,lease_until='-infinity',
        ready_at=coalesce((SELECT min(available_at) FROM push_deliveries WHERE owner_id=$1 AND state='waiting'),'infinity')
        WHERE owner_id=$1`,[owner.owner_id]);
    });
  }
}
