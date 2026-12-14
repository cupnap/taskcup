import {commentAudienceCte} from '../../core/comment-audience';
import { DiagnosticJobs } from '../../core/diagnostics/jobs';
import {pluginSigningKey} from '../../core/plugin-signing';
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { Pool, type PoolClient } from 'pg';
import { StringDecoder } from 'node:string_decoder';
import { AccessService, ApiError, Database, EventBus, visibleIssues, type Transaction } from '../../core';
import { BackgroundPoll } from '../../core/background-poll';
import { siteOutbound } from '../../core/outbound';
import { siteBaseUrl } from '../../core/site-settings';
import { positiveSetting } from '../../core/token-admission';
import { SecretStore } from '../secrets';
import { notifyWebhookOwner } from '../notifications';
import { shortRequestMs } from './admission';
import { claim, inspectWebhookQueue, webhookDeliveryWork } from './claim';
import {commentTargetAudienceSql,commentWebhookEvent} from './comment-target';
import { securityChatPayload } from './chat-payload';
import {oauthWebhookLive} from './oauth-lease';
import { type DeliveryRecord, WebhookProjection } from './payload';
import { webhookSignature, webhookSignatureHeader } from './signature';
import { cancelPending, type SubscriptionRecord, webhookEndpoint, webhookSecret, WebhookSubscriptions } from './subscriptions';
import {isProjectLifecycleEvent,securitySystemWebhookAction,type Actor,type DeliveredEvent,type WebhookPayload,type WebhookSubscription,type WebhookTransport} from '@taskcup/shared';

type Reason = NonNullable<WebhookSubscription['pauseReason']>;
type Status = 'retry' | 'delivered' | 'failed' | 'cancelled' | 'skipped';
type Result = {status: Status; error?: string; code?: number; response?: string; pause?: Reason};
type Credentials = {url: string; revision: string; secrets: string[]; attempt: number; plugin:boolean; protectedComment:boolean; transport:WebhookTransport};

const dbSubscription = `SELECT id,project_id AS "projectId",owner_id AS "ownerId",actor_id AS "actorId",
  url,events,tql,state,revision,exclude_body AS "excludeBody",queue_generation,transport,plugin_installation_id,oauth_grant_id IS NOT NULL AS "oauthManaged",
  oauth_trigger AS "oauthTrigger",
  NOT ${oauthWebhookLive} AS expired,previous_secret_until > statement_timestamp() AS "hasPrevious"
  FROM webhook_subscriptions s WHERE id=$1`;
type WorkerSubscription = SubscriptionRecord & {expired:boolean|null; hasPrevious: boolean | null; queue_generation: string; plugin_installation_id:string|null};

const secretsInText = /\b(?:trk_|whsec_|toa_|tor_|toc_|tov_|ocs_)[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g;
const agentHeader = {'user-agent':'Taskcup-Webhooks/1'};
const activePollMs = 80;
function cleanResponse(body: Buffer, signature: string, secrets: readonly string[]) {
  let text = body.toString('utf8').replaceAll('\0','');
  for (const word of [signature, ...signature.split(',').slice(1).map(part => part.slice(3)), ...secrets])
    text = text.replaceAll(word, '[redacted]');
  text = text.replace(/\b(?:trk_|whsec_|toa_|tor_|toc_|tov_|ocs_)[A-Za-z0-9_-]{0,43}/g,'[redacted]')
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi,'[redacted]');
  return new StringDecoder('utf8').write(Buffer.from(text).subarray(0,4096));
}

@Injectable()
export class WebhookWorker implements OnApplicationBootstrap, OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WebhookWorker.name);
  private readonly stop = new AbortController();
  private readonly globalLimit = positiveSetting('WEBHOOK_GLOBAL_CONCURRENCY',16);
  private readonly subscriptionLimit = positiveSetting('WEBHOOK_SUBSCRIPTION_CONCURRENCY',2);
  private readonly failureDays = positiveSetting('WEBHOOK_FAILURE_DAYS',3);
  private readonly retryWindow = positiveSetting('WEBHOOK_RETRY_WINDOW_MS',86400000);
  private readonly retryBase = positiveSetting('WEBHOOK_RETRY_BASE_MS',1000);
  private readonly jobs = new Set<Promise<void>>();
  private readonly poll: BackgroundPoll;
  private unwatch?: () => void;
  private unsubscribe?: () => void;
  private readonly connections: Pool;

  private readonly diagnostic: ReturnType<DiagnosticJobs['register']>;

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(WebhookProjection) private readonly projection: WebhookProjection,
    @Inject(SecretStore) private readonly secrets: SecretStore,
    @Inject(EventBus) private readonly events: EventBus,
    @Inject(WebhookSubscriptions) private readonly subscriptions: WebhookSubscriptions,
    @Inject(DiagnosticJobs) jobs: DiagnosticJobs,
  ) {
    this.diagnostic = jobs.register(webhookDeliveryWork);
    this.poll = new BackgroundPoll(() => this.pump(), {
      idle:{initialMs:activePollMs,maxMs:5000},
      diagnostic:this.diagnostic,
      onError:() => {
        this.logger.warn('Could not claim webhook delivery');
        return 500;
      },
    });
    // Keep network waits off the pool used by interactive requests.
    this.connections = new Pool({...this.db.pool.options, max:this.globalLimit + 1});
    this.connections.on('error', () => this.logger.warn('Delivery connection closed'));
  }

  onModuleInit() {
    this.unsubscribe = this.events.subscribe((event, signal) => this.reconcileAccess(event, signal),
      {mode:'durable', name:'webhooks.access'});
  }

  async onApplicationBootstrap() {
    if (this.globalLimit > 16) await this.db.pool.query(
      'INSERT INTO webhook_claim_slots(slot) SELECT n FROM generate_series(17,$1::int) n ON CONFLICT DO NOTHING',
      [this.globalLimit],
    );
    this.unwatch = this.db.onWork(webhookDeliveryWork, () => this.poll.wake());
    this.poll.start(activePollMs);
  }

  async onModuleDestroy() {
    this.stop.abort();
    this.unsubscribe?.();
    this.unwatch?.();
    await this.poll.stop();
    await Promise.all(this.jobs);
    await this.connections.end();
    this.diagnostic.remove();
  }

  private async pump() {
    if (!this.jobs.size) {
      // Avoid opening a claim transaction for an idle queue. Running deliveries
      // still need the regular abandonment check, including on other replicas.
      const waitMs = await inspectWebhookQueue(this.connections);
      if (waitMs === null) return 'idle' as const;
      if (waitMs > 0) return {idleUntil:waitMs};
    }
    while (!this.stop.signal.aborted && this.jobs.size < this.globalLimit) {
      const client = await this.connections.connect();
      let claimed: Awaited<ReturnType<typeof claim>>;
      const connection = new AbortController();
      const closed = () => connection.abort();
      client.on('error', closed);
      try {
        claimed = await claim(client, this.globalLimit, this.subscriptionLimit);
      } catch (error) {
        client.off('error', closed);
        client.release(true);
        throw error;
      }
      if (!claimed) {
        client.off('error', closed);
        client.release();
        return activePollMs;
      }
      const handling = this.deliver(client, claimed.job, claimed.shortRequest, AbortSignal.any([this.stop.signal, connection.signal]))
        .then(() => { client.off('error', closed); client.release(connection.signal.aborted); }, () => {
          client.off('error', closed);
          client.release(true);
          this.logger.warn('Delivery interrupted before it could be recorded');
        }).finally(() => {
          this.jobs.delete(handling);
          this.poll.wake();
        });
      this.jobs.add(handling);
    }
    return activePollMs;
  }

  private async reconcileAccess(event: DeliveredEvent, signal: AbortSignal) {
    let predicate: string;
    let values: string[];
    switch (event.type) {
      case 'session.revoked':
        predicate = '(owner_id=$2 OR actor_id=$2)';
        values = [event.payload.userId];
        break;
      case 'project.member.changed':
        predicate = '(owner_id=$2 OR actor_id=$2) AND (project_id IS NULL OR project_id=$3)';
        values = [event.payload.userId,event.payload.projectId];
        break;
      case 'permissions.changed':
        predicate = '(project_id IS NULL OR project_id=$2)';
        values = [event.payload.projectId];
        break;
      default: return;
    }
    let after: string | null = null;
    for (;;) {
      signal.throwIfAborted();
      const {rows}: {rows:{id:string}[]} = await this.db.pool.query<{id:string}>(
        `SELECT id FROM webhook_subscriptions WHERE state='active' AND ($1::uuid IS NULL OR id>$1)
         AND ${predicate} ORDER BY id LIMIT 100`, [after,...values],
      );
      for (const {id} of rows) {
        signal.throwIfAborted();
        await this.db.transaction(async tx => {
          const {rows:[sub]} = await tx.client.query<WorkerSubscription>(dbSubscription+' FOR UPDATE', [id]);
          if (sub?.state !== 'active' || sub.expired) return;
          const actor = await this.subscriptions.resolveDeliveryActor(tx.client, sub.projectId, sub.ownerId, sub.actorId,sub.oauthManaged ? sub.id : undefined);
          if (actor.reason) await this.pause(tx, sub, actor.reason);
        });
      }
      if (rows.length < 100) return;
      after = rows.at(-1)!.id;
    }
  }

  private async deliver(client: PoolClient, job: DeliveryRecord, shortRequest: boolean, signal: AbortSignal) {
    signal.throwIfAborted();
    const {rows:[sub]} = await client.query<WorkerSubscription>(dbSubscription, [job.subscription_id]);
    if (sub?.state !== 'active' || sub.queue_generation !== job.queue_generation) {
      if (sub) await this.finish(job, sub.revision, {status:'cancelled',error:'WEBHOOK_DISABLED'});
      return;
    }
    if (sub.expired) {
      await this.finish(job,sub.revision,{status:'cancelled',error:'WEBHOOK_EXPIRED'});
      return;
    }
    let result: Awaited<ReturnType<WebhookProjection['build']>>;
    try {
      result = await this.projection.build(client, sub, job, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      await this.finish(job,sub.revision,{status:'retry',error:'WEBHOOK_PROJECTION_FAILED'},false,commentWebhookEvent(job.event_type));
      return;
    }
    if (!('body' in result) || !result.body) {
      const outcome: Result = 'reason' in result
        ? {status:'cancelled',error:'WEBHOOK_ACTOR_UNAVAILABLE',pause:result.reason}
        : {status:'skipped',error:'WEBHOOK_NOT_MATCHED'};
      await this.finish(job, sub.revision, outcome);
      return;
    }
    const body = sub.excludeBody ? '' : JSON.stringify(result.body, (_key, value: unknown) =>
      typeof value === 'string' ? value.replace(secretsInText,'[redacted]') : value);
    const headers: Record<string,string> = sub.excludeBody
      ? {...agentHeader,'x-taskcup-event-id':job.event_id,'x-taskcup-event-type':job.event_type}
      : {...agentHeader,'content-type':'application/json'};
    const issues = [...new Set(result.body.objects.flatMap(object =>
      object.kind === 'issue' ? [object.id] : 'issueId' in object && object.issueId ? [object.issueId] : [],
    ))];
    const commentIds = result.body.objects.flatMap(object => object.kind==='issue' && object.comment ? [object.comment.id] : []);
    const runIds = result.body.objects.flatMap(object => object.kind==='automation-run' ? [object.id] : []);
    const transport = sub.transport ?? 'webhook';
    const wireBody = transport==='webhook' ? body : JSON.stringify(securityChatPayload(transport,result.body,await siteBaseUrl(client)));
    const credentials = await this.beginAttempt(job,sub.revision,result.body,body,headers,issues,commentIds,runIds,signal);
    if (!credentials) return;
    signal.throwIfAborted();
    const stamp = Math.floor(Date.now()/1000);
    const keys = credentials.plugin ? credentials.secrets.map(secret=>pluginSigningKey(secret,'webhook')) : credentials.secrets;
    const signature = credentials.transport==='webhook' ? webhookSignature(body,stamp,keys) : undefined;
    const requestSignal = shortRequest ? AbortSignal.any([signal, AbortSignal.timeout(shortRequestMs)]) : signal;
    const capture = credentials.transport==='webhook' && !securitySystemWebhookAction(job.event_type);
    const outcome = await this.send(credentials.url,wireBody,headers,signature,credentials.secrets,requestSignal,capture);
    if (signal.aborted) throw signal.reason;
    await this.finish({...job, attempt_count:credentials.attempt}, credentials.revision, outcome, true, credentials.protectedComment);
  }

  private async commentAdmission(client:PoolClient, actor:Actor, job:DeliveryRecord, ids:string[]) {
    // Serialize admission with comment edits and deletions. These locks end before sending HTTP.
    await client.query('SELECT id FROM issue_comments WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE',[ids]);
    const scope = visibleIssues(this.access,actor);
    const values:unknown[] = [...scope.values];
    const comments = '$'+values.push(ids);
    const targets = '$'+values.push(JSON.stringify(job.targets));
    const person = '$'+values.push(actor.id);
    const event = '$'+values.push(job.event_type)+'::text';
    const project = '$'+values.push(job.project_id);
    const {rows:[check]} = await client.query<{allowed:number;protected:boolean}>(`
      WITH ${commentAudienceCte(person,`SELECT ${project}::uuid AS project_id`)}
      SELECT count(*)::int AS allowed,coalesce(bool_or(protected),false) AS protected FROM (
        SELECT bool_or(target ? 'commentAccess' OR target ? 'commentNextAccess' OR c.visibility_kind<>'public') AS protected
        FROM jsonb_array_elements(${targets}::jsonb) target
        JOIN (${scope.sql}) i ON i.id=(target->>'issueId')::uuid AND i.project_id=${project}
        LEFT JOIN issue_comments c ON c.id=(target->>'commentId')::uuid AND c.issue_id=i.id
        WHERE (target->>'commentId')::uuid=ANY(${comments}::uuid[])
        GROUP BY target->>'commentId' HAVING bool_and(${commentTargetAudienceSql('target',event,person,'(SELECT keys FROM comment_audience)')})
      ) admitted`,values);
    return check?.allowed===ids.length ? check.protected : undefined;
  }

  private async automationAdmission(client:PoolClient,actor:Actor,projectId:string|null,ids:string[]) {
    const allowed = projectId ? await this.access.can(actor,'automation.manage',{projectId},client,'read')
      : await this.access.can(actor,'automation.admin',{},client,'read');
    if (!allowed) return;
    const source = `FROM automation_runs r JOIN issue_comments c ON c.id=(r.context#>>'{commentSource,commentId}')::uuid
      WHERE r.id=ANY($1::uuid[])`;
    await client.query(`SELECT c.id ${source} ORDER BY c.id FOR SHARE OF c`,[ids]);
    const {readableAutomationRuns} = await import('../automation');
    if ((await readableAutomationRuns(this.access,client,actor,ids)).length!==ids.length) return;
    const {rows:[decision]} = await client.query<{restricted:boolean}>(`SELECT EXISTS (
      SELECT FROM automation_runs r WHERE r.id=ANY($1::uuid[]) AND (
        r.context->'commentSource' ?| ARRAY['commentAccess','commentNextAccess','commentRunAccess'])
      UNION ALL SELECT ${source} AND c.visibility_kind<>'public'
      ) AS restricted`,[ids]);
    return decision?.restricted === true;
  }

  private beginAttempt(job:DeliveryRecord,revision:string,event:WebhookPayload,body:string,headers:Record<string,string>,issueIds:string[],commentIds:string[],runIds:string[],signal:AbortSignal): Promise<Credentials|undefined> {
    const projected = commentIds.length>0 || runIds.length>0;
    const security = !!securitySystemWebhookAction(job.event_type);
    return this.db.transaction(async ({client}) => {
      if (projected || security) await this.access.lockPermissionChanges(client,'shared');
      const projects = new Set<string>();
      if (job.project_id && !isProjectLifecycleEvent(job.event_type)) projects.add(job.project_id);
      if (job.event_type==='projects.migration.completed') {
        for (const {targetProjectId} of job.targets) if (targetProjectId) projects.add(targetProjectId);
      }
      // The project purge takes the project lock before scrubbing webhook rows.
      // Keep the same lock order when admitting a projected delivery.
      const live = !projects.size || (await client.query(
        'SELECT id FROM projects WHERE id=ANY($1::uuid[]) AND trashed_at IS NULL ORDER BY id FOR SHARE',[[...projects]],
      )).rowCount === projects.size;
      const {rows:[sub]} = await client.query<WorkerSubscription>(dbSubscription + ' FOR UPDATE', [job.subscription_id]);
      if (!live || !sub || sub.state !== 'active' || sub.revision !== revision) {
        await this.changed(client, job, sub);
        return;
      }
      if (issueIds.length && (await client.query('SELECT id FROM issues WHERE id=ANY($1::uuid[])', [issueIds])).rowCount !== issueIds.length) {
        // A purge between projection and admission invalidated the wire body.
        // Re-project the job to retain any other readable items in its batch.
        await this.changed(client,job,sub);
        return;
      }
      let protectedComment: boolean|undefined = false;
      if (projected) {
        const {actor} = await this.subscriptions.resolveDeliveryActor(client,sub.projectId,sub.ownerId,sub.actorId,sub.oauthManaged ? sub.id : undefined);
        protectedComment = actor && (commentIds.length
          ? await this.commentAdmission(client,actor,job,commentIds)
          : await this.automationAdmission(client,actor,job.project_id,runIds));
        if (protectedComment === undefined) {
          await this.changed(client,job,sub);
          return;
        }
      }
      if (!projected && sub.oauthManaged && !(await this.subscriptions.resolveDeliveryActor(client,sub.projectId,sub.ownerId,sub.actorId,sub.id)).actor) {
        await client.query("UPDATE webhook_deliveries SET status='cancelled',worker_pid=NULL,finished_at=now(),error_code='WEBHOOK_ACTOR_UNAVAILABLE' WHERE id=$1",[job.id]);
        return;
      }
      const transport = sub.transport ?? 'webhook';
      if (securitySystemWebhookAction(job.event_type) || transport!=='webhook') {
        if (!await this.projection.recheckSecurity(client,sub,job,event,signal)) {
          await this.changed(client,job,sub);
          return;
        }
      }
      const secret = await this.secrets.read(client,transport==='webhook'?webhookSecret(sub.id):webhookEndpoint(sub.id));
      if (!secret) throw Error('Webhook credential is unavailable');
      const previous = transport==='webhook' && sub.hasPrevious && await this.secrets.read(client,webhookSecret(sub.id,true));
      const attempt = job.attempt_count + 1;
      await client.query('UPDATE webhook_deliveries SET attempt_count=$2 WHERE id=$1', [job.id,attempt]);
      await client.query(
        'INSERT INTO webhook_attempts(delivery_id,number,request_headers,request_body) VALUES($1,$2,$3,$4)',
        [job.id,attempt,headers,body],
      );
      return {url:transport==='webhook'?sub.url:secret,revision,attempt,transport,plugin:!!sub.plugin_installation_id,protectedComment,
        secrets:transport==='webhook'?(previous?[secret,previous]:[secret]):[]};
    });
  }

  private async send(url:string,body:string,headers:Record<string,string>,signature:string|undefined,secrets:string[],signal:AbortSignal,capture:boolean):Promise<Result> {
    try {
      const reply = await siteOutbound(this.db.pool).request(url, {
        method:'POST', body, signal, captureBytes:capture?4096:1,
        headers:signature?{...headers,[webhookSignatureHeader]:signature}:headers,
      });
      const response = capture && signature ? cleanResponse(reply.body,signature,secrets) : undefined;
      const code = reply.status;
      if (code >= 200 && code < 300) return {status:'delivered',code,response};
      if (code === 410) return {status:'failed',code,response,error:'WEBHOOK_GONE',pause:'endpoint_gone'};
      if (code === 408 || code === 429 || code >= 500) return {status:'retry',code,response,error:'WEBHOOK_HTTP_ERROR'};
      return {status:'failed',code,response,error:'WEBHOOK_HTTP_ERROR'};
    } catch (error) {
      if (error instanceof ApiError) {
        const code = (error.getResponse() as {error:{code:string}}).error.code;
        return {status:error.getStatus() === 400 ? 'failed' : 'retry',error:code};
      }
      return {status:'retry',error:'OUTBOUND_FAILED'};
    }
  }

  private async changed(client: PoolClient, job: DeliveryRecord, sub: WorkerSubscription | undefined) {
    const active = sub?.state === 'active' && sub.queue_generation === job.queue_generation;
    await client.query(
      `UPDATE webhook_deliveries SET status=$2,worker_pid=NULL,available_at=clock_timestamp(),
        finished_at=CASE WHEN $2='cancelled' THEN clock_timestamp() END,error_code=$3 WHERE id=$1`,
      [job.id,active ? 'retry' : 'cancelled',active ? null : 'WEBHOOK_DISABLED'],
    );
  }

  private finish(job: DeliveryRecord, revision: string, result: Result, attempted = false, protectedComment = false) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      const {rows:[sub]} = await client.query<WorkerSubscription>(dbSubscription + ' FOR UPDATE', [job.subscription_id]);
      if (!sub) return;
      if (attempted) await client.query(
        `UPDATE webhook_attempts SET finished_at=clock_timestamp(),response_code=$3,
          response_body=CASE WHEN request_body IS NULL OR request_body='' THEN NULL ELSE $4 END,error_code=$5
          WHERE delivery_id=$1 AND number=$2`, [job.id,job.attempt_count,result.code,result.response,result.error],
      );
      if (sub.revision !== revision && (!attempted || result.status === 'retry')) {
        await this.changed(client, job, sub);
        return;
      }
      const remaining = this.retryWindow - (Date.now() - job.created_at.getTime());
      const status = result.status === 'retry' && remaining <= 0 ? 'failed' : result.status;
      const delay = status === 'retry' ? Math.min(remaining,
        Math.ceil(Math.min(3600000, this.retryBase * 2 ** Math.min(20, Math.max(0, job.attempt_count - 1))) * (0.8 + Math.random() * 0.4))) : 0;
      await client.query(
        `UPDATE webhook_deliveries SET status=$2,worker_pid=NULL,available_at=clock_timestamp()+$3*interval '1 millisecond',
         finished_at=CASE WHEN $2<>'retry' THEN clock_timestamp() END,response_code=$4,error_code=$5 WHERE id=$1`,
        [job.id,status,delay,result.code,result.error],
      );
      // Subscription-wide health is visible to project managers who may not read this comment.
      if (protectedComment || sub.state !== 'active' || sub.revision !== revision) return;
      if (result.pause) await this.pause(tx, sub, result.pause);
      else if (status === 'delivered') await client.query(
        'UPDATE webhook_subscriptions SET failure_since=NULL,last_success_at=clock_timestamp() WHERE id=$1', [sub.id],
      );
      else if (status === 'failed' || status === 'retry') {
        const {rows:[health]} = await client.query<{expired: boolean}>(
          `UPDATE webhook_subscriptions SET failure_since=coalesce(failure_since,clock_timestamp()),last_failure_at=clock_timestamp()
           WHERE id=$1 RETURNING failure_since <= clock_timestamp()-$2*interval '1 day' AS expired`, [sub.id,this.failureDays],
        );
        if (health?.expired) await this.pause(tx, sub, 'continuous_failures');
      }
    });
  }

  private async pause(tx: Transaction, sub: WorkerSubscription, reason: Reason) {
    const {client} = tx;
    const state = reason === 'endpoint_gone' || reason === 'continuous_failures' ? 'disabled' : 'paused';
    await client.query(
      `UPDATE webhook_subscriptions SET state=$2,pause_reason=$3,revision=revision+1,queue_generation=queue_generation+1,updated_at=clock_timestamp()
       WHERE id=$1`, [sub.id,state,reason],
    );
    await cancelPending(client, sub.id, 'WEBHOOK_'+reason.toUpperCase());
    await notifyWebhookOwner(tx, sub.ownerId, sub.id, reason);
  }
}
