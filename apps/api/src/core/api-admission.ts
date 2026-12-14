import {hash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {Injectable, SetMetadata, type CallHandler, type ExecutionContext, type NestInterceptor} from '@nestjs/common';
import type {Request, Response} from 'express';
import type {Action, Actor, ApiLimitPolicy} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {defer, lastValueFrom} from 'rxjs';
import {ApiError} from './errors';
import type {Database,EventBus} from './database';
import {positiveSetting} from './token-admission';
import {addressBudgetKey} from './client-address';

const issueWriteBudgetActions = Symbol('Issue write budget permissions');
type IssueWriteActions = (input:{
  request:Request; connection:Pick<PoolClient,'query'>; issueId:string; actorId:string;
})=>readonly Action[]|Promise<readonly Action[]>;
// Dynamic mutation routes declare the actions needed before charging a shared
// issue counter. The handler still enforces the workflow and field permissions.
export const IssueWriteBudget = (actions:IssueWriteActions) => SetMetadata(issueWriteBudgetActions,actions);
export function issueWriteActions(handler:Function):IssueWriteActions|undefined {
  return Reflect.getOwnMetadata(issueWriteBudgetActions,handler);
}

const readQuotaEstimate = Symbol('API read quota work estimate');
type ReadWork = (request:Request)=>number;
export const EstimateReadWork = (estimate:ReadWork) => SetMetadata(readQuotaEstimate,estimate);
export function estimatedReadWork(handler:Function):ReadWork|undefined {
  return Reflect.getOwnMetadata(readQuotaEstimate,handler);
}

export function pageReadWork(size:unknown, offset=0) {
  const limit = typeof size==='string' && /^\d+$/.test(size) ? Number(size) : size;
  const rows = typeof limit==='number' && Number.isSafeInteger(limit) && limit>0 ? Math.min(limit,100) : 0;
  return Math.floor(rows/32)+Math.floor(offset/100);
}

const recoveryRoute = Symbol('Session administrator rate limit recovery');
export const ApiLimitRecovery = () => SetMetadata(recoveryRoute,true);
export const isApiLimitRecovery = (handler:Function) => Reflect.getOwnMetadata(recoveryRoute,handler) === true;

const resultProjection = Symbol('Result data for API quota');
export const ReadQuotaResults = <T>(select:(result:T)=>unknown) => SetMetadata(resultProjection,select);
const manualCharge = Symbol('Read quota charged before writing a protocol response');
export const ManualReadQuota = () => SetMetadata(manualCharge,true);
export const hasManualReadQuota = (handler:Function) => Reflect.getOwnMetadata(manualCharge,handler) === true;
const headSkipsRead = Symbol('HEAD answers without reading the result');
export const HeadSkipsRead = () => SetMetadata(headSkipsRead,true);
export const skipsReadOnHead = (handler:Function) => Reflect.getOwnMetadata(headSkipsRead,handler) === true;
const fixedPayload = Symbol('Read response with no result collection');
export const FixedReadQuota = (reason:string) => SetMetadata(fixedPayload,reason);
export const fixedReadQuota = (handler:Function):string|undefined => Reflect.getOwnMetadata(fixedPayload,handler);

const isRecord = (value:unknown):value is Record<string,unknown> => {
  if (!value || typeof value!=='object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype===null || prototype===Object.prototype;
};
const objectId = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

function returnedObjectPoints(result:unknown) {
  // An envelope and its scalar fields cost the base request. Count entries in
  // lists and ID-keyed maps, including nested collections such as issue comments.
  const pending = [result];
  let points = 0;
  while (pending.length) {
    const value = pending.pop();
    if (Array.isArray(value)) {
      for (const entry of value) {
        if (entry!=null && !Array.isArray(entry)) points++;
        if (entry && typeof entry==='object') pending.push(entry);
      }
    } else if (isRecord(value)) {
      for (const [key,entry] of Object.entries(value)) {
        if (entry!=null && key.length===36 && objectId.test(key)) points++;
        if (entry && typeof entry==='object') pending.push(entry);
      }
    }
  }
  return points;
}

@Injectable()
export class ReadQuotaInterceptor implements NestInterceptor {
  intercept(context:ExecutionContext,next:CallHandler) {
    if (context.getType()!=='http') return next.handle();
    const {chargeReadQuota} = context.switchToHttp().getRequest<{chargeReadQuota?:ChargeReadQuota}>();
    const handler = context.getHandler();
    if (!chargeReadQuota || hasManualReadQuota(handler) || fixedReadQuota(handler)) return next.handle();
    const results:((result:unknown)=>unknown)|undefined = Reflect.getOwnMetadata(resultProjection,handler);
    return defer(()=>chargeReadQuota(async ()=>{
      const result:unknown=await lastValueFrom(next.handle());
      return result;
    },{results}));
  }
}

const identityReads = new Set<Action>([
  'account.self', 'permission-directory.people.browse', 'project.members.view', 'admin.users.manage',
]);
export const pointsQuotaReason = 'taskcup-points-quota';
const reasons: Record<string,string> = {
  burst:'taskcup-burst-based',
  'issue-short':'taskcup-per-issue-on-write',
  'issue-long':'taskcup-per-issue-on-write',
  quota:pointsQuotaReason,
  user:'taskcup-user-based',
  session:'taskcup-session-based',
  ip:'taskcup-ip-based',
};
const jiraCompatibilityReasons: Record<string,string> = {
  burst:'jira-burst-based',
  'issue-short':'jira-per-issue-on-write',
  'issue-long':'jira-per-issue-on-write',
  quota:'jira-quota-tenant-based',
};
type Allowance = {capacity:number;remaining:number};
type Budget = Allowance & {kind:string;retry_ms:number|null;reset_at:Date|null};
type Policy = {version:number;settings:Omit<ApiLimitPolicy,'version'>};
type ReadCharge<T> = {
  results?:(data:T)=>unknown; work?:number; rows?:(data:T)=>number; dispose?:(data:T)=>void|Promise<void>;
};
export type ChargeReadQuota = <T>(read:(afterWait:boolean)=>Promise<T>, options?:ReadCharge<T>)=>Promise<T>;

export function chargeRead<T>(request:{chargeReadQuota?:ChargeReadQuota},read:(afterWait:boolean)=>Promise<T>,options?:ReadCharge<T>) {
  return request.chargeReadQuota ? request.chargeReadQuota(read,options) : read(false);
}
type Admission = {
  account?:string;session?:string;integration?:string;endpoint?:string;issueId?:string;points:number;
  address?:string;recovery?:boolean;quotaOnly?:boolean;jiraCompatibility?:boolean;
};

export function apiLimitHeaders(response: Response|undefined, allowance: Allowance) {
  if (response?.headersSent) return;
  response?.setHeader('X-RateLimit-Limit',String(allowance.capacity));
  response?.setHeader('X-RateLimit-Remaining',String(allowance.remaining));
  response?.setHeader('X-RateLimit-NearLimit',String(allowance.remaining===0 || allowance.remaining < allowance.capacity / 5));
}

export function apiLimitRejected(response: Response|undefined, allowance: Allowance, reason:string, retryAfter:number, reset:Date): never {
  apiLimitHeaders(response,allowance);
  if (response && !response.headersSent) {
    response.setHeader('X-RateLimit-Reset',reset.toISOString());
    response.setHeader('RateLimit-Reason',reason);
    response.setHeader('Retry-After',String(retryAfter));
  }
  throw new ApiError(429,'RATE_LIMITED','API request budget exhausted');
}

export class ApiAdmission {
  private readonly wait = positiveSetting('API_RATE_WAIT_MS',1000);
  private snapshot?:{until:number;result:Promise<Policy>};
  private minimumVersion=0;

  constructor(private readonly db: Pick<Database,'pool'>, events?:EventBus) {
    events?.subscribe(event=>{
      if (event.type==='api-limits.changed') this.invalidate(event.payload.version);
    },{name:'api-limits.policy-cache',mode:'broadcast'});
  }

  invalidate(version:number) {
    if (version<=this.minimumVersion) return;
    this.minimumVersion=version;
    this.snapshot=undefined;
  }

  private async settings() {
    for (;;) {
      if (!this.snapshot || this.snapshot.until<=performance.now()) {
        const result=this.db.pool.query<Policy>('SELECT version,settings FROM api_limit_policy WHERE singleton')
          .then(({rows})=>rows[0]!);
        // Refresh after a missed broadcast or a delayed outbox.
        this.snapshot={until:performance.now()+5000,result};
      }
      const current=this.snapshot;
      try {
        const policy=await current.result;
        if (policy.version>=this.minimumVersion) {
          this.minimumVersion=policy.version;
          return policy.settings;
        }
      } catch (error) {
        if (this.snapshot===current) this.snapshot=undefined;
        throw error;
      }
      if (this.snapshot===current) this.snapshot=undefined;
    }
  }

  async acquireIp(address:()=>Promise<string>, response?:Response, authenticated?:()=>Promise<boolean>) {
    const ip=(await this.settings()).ip;
    if (!ip || await authenticated?.()) return;
    await this.waitForBudget({address:hash('sha256',addressBudgetKey(await address(),ip.ipv6Prefix ?? 64)),points:0},response);
  }

  async acquireIssueWrite(resolve:()=>Promise<string|null>,response?:Response) {
    if (!(await this.settings()).issue) return;
    const issueId=await resolve();
    if (!issueId) return;
    await this.waitForBudget({issueId,points:0},response,async()=>{
      if (await resolve()!==issueId) throw new ApiError(409,'CONFLICT','The work item changed. Review its current values and try again.');
    });
  }

  async acquire(actor:Actor, action:Action, target:{
    endpoint:string; readOnly:boolean; issueId?:()=>Promise<string|undefined>; response?:Response;
    recovery:boolean; jiraCompatibility?:boolean; estimateWork?:()=>number;
  }, revalidate:()=>Promise<void>) {
    if (actor.anonymous || action==='api-limits.inspect' || action==='api-limits.manage') return;
    const settings=await this.settings();
    const token = actor.token;
    const integration = token?.oauthClientId ? 'oauth/'+token.oauthClientId
      : token?.pluginInstallationId ? 'plugin/'+token.pluginInstallationId : token ? 'token/'+token.id : undefined;
    const accountRule=!target.recovery && !settings.exemptUserIds.includes(actor.id) &&
      (settings.user || settings.userOverrides[actor.id] || (actor.sessionId && settings.session));
    const issueId=settings.issue && !target.readOnly ? await target.issueId?.() : undefined;
    const quota=!target.recovery && settings.pointsPerHour!==null;
    if (!accountRule && !issueId && !quota && (!settings.burst || target.recovery)) return;
    const base = target.readOnly ? (identityReads.has(action) ? 3 : 2) : 1;
    const points = base + (quota && target.readOnly ? target.estimateWork?.() ?? 0 : 0);
    await this.waitForBudget({
      account:actor.id,session:actor.sessionId || undefined,integration,endpoint:target.recovery ? undefined : target.endpoint,
      issueId,points,recovery:target.recovery,jiraCompatibility:target.jiraCompatibility,
    },target.response,revalidate);
    if (quota && target.readOnly) {
      // HEAD runs the GET handler and discards its body, so it pays for the same records.
      const charge:ChargeReadQuota=async (read,{results,rows,dispose,work=0}={})=>{
        const measure=(data:Awaited<ReturnType<typeof read>>)=>
          work+(rows ? rows(data) : returnedObjectPoints(results ? results(data) : data));
        let data=await read(false);
        let usable=true;
        const release=async ()=>{
          if (!usable) return;
          usable=false;
          await dispose?.(data);
        };
        try {
          const extra=measure(data);
          if (extra) await this.waitForBudget({
            account:actor.id,points:extra,quotaOnly:true,jiraCompatibility:target.jiraCompatibility,
          },target.response,async ()=>{
            // Repeat visibility against the live credential after waiting. Close
            // any staged files or other resources before building a replacement.
            await release();
            await revalidate();
            data=await read(true);
            usable=true;
            return measure(data);
          });
          return data;
        } catch (error) {
          await release();
          throw error;
        }
      };
      return charge;
    }
  }

  private async waitForBudget(admission:Admission, response?:Response, revalidate?:()=>Promise<void|number>) {
    const deadline = performance.now()+this.wait;
    for (;;) {
      const {rows:[budget]} = await this.db.pool.query<Budget>(
        'SELECT * FROM api_limit_admit($1,$2,$3,$4,$5,$6,$7,$8,$9)',[
          admission.account ?? null,admission.session ?? null,admission.integration ?? null,admission.endpoint ?? null,
          admission.issueId ?? null,admission.points,admission.address ?? null,!!admission.recovery,!!admission.quotaOnly,
        ],
      );
      if (!budget) return;
      if (!budget.retry_ms) {
        const previous = Number(response?.getHeader('X-RateLimit-Remaining'))/Number(response?.getHeader('X-RateLimit-Limit'));
        if (!admission.quotaOnly || !Number.isFinite(previous) || budget.remaining/budget.capacity<=previous)
          apiLimitHeaders(response,budget);
        return;
      }
      const left = deadline-performance.now();
      if (left<=0) {
        const compatibleReason=admission.jiraCompatibility ? jiraCompatibilityReasons[budget.kind] : undefined;
        apiLimitRejected(response,budget,compatibleReason ?? reasons[budget.kind]!,Math.ceil(budget.retry_ms/1000),budget.reset_at!);
      }
      const abort = new AbortController();
      const close = () => abort.abort();
      response?.once('close',close);
      try {
        if (response?.destroyed) abort.abort();
        await delay(Math.min(left,budget.retry_ms),undefined,{signal:abort.signal});
      } catch (error) {
        if (!abort.signal.aborted) throw error;
        throw new ApiError(499,'REQUEST_CLOSED','Request closed');
      } finally {
        response?.off('close',close);
      }
      const cost=await revalidate?.();
      if (typeof cost==='number') {
        if (!cost) return;
        admission.points=cost;
      }
    }
  }
}
