import type { LoggerService } from '@nestjs/common';
import { aiGenerationFeatureSchema, observabilityLogComponentSchema, type AiGenerationFeature, type ObservabilityLogLevel } from '@taskcup/shared';

const databaseFailures = ['databaseConnection','databaseConflict','databaseTimeout'] as const;
export type DatabaseFailure = (typeof databaseFailures)[number];

export type DiagnosticLog = {
  timestamp: string;
  level: Exclude<ObservabilityLogLevel['level'],'off'>;
  component: ObservabilityLogLevel['component'];
  event: 'framework' | 'request' | 'request_failed' | 'network_policy_bypass' | 'issue_transfer_retry'
    | 'schema_backfill_skipped' | 'schema_backfill_retry' | 'backfill_portion_deferred' | 'backfill_portion_failed'
    | 'mail_bulk_projections_expired' | 'ai_job_failed' | 'project_record_rejected' | 'oauth_client_document_failed';
  host?: string;
  remoteId?: string;
  jobId?: string;
  attempts?: number;
  errorCode?: string;
  inputCode?: string;
  route?: string;
  method?: string;
  status?: number;
  durationMs?: number;
  errorClass?: string;
  sqlState?: string;
  databaseFailure?: DatabaseFailure;
  job?: string;
  reason?: 'missing' | 'proof_conflict' | 'database_error';
  retryAfterMs?: number;
  discarded?: number;
  source?: 'provider' | 'taskcup' | 'action';
  feature?: AiGenerationFeature;
};

const priorities = {debug:0,info:1,warn:2,error:3,off:4};
const contextComponents: ReadonlyMap<unknown,ObservabilityLogLevel['component']> = new Map([
  ['API','http'], ['Database','database'], ['Backfills','database'], ['Outbox','outbox'], ['QueryExecution','tql'],
  ['WebhookWorker','deliveries'], ['MailWorker','deliveries'], ['MailPoller','deliveries'], ['MailEnqueue','deliveries'], ['Git','deliveries'],
]);
const diagnosticErrors = new Set(['Error','TypeError','RangeError','SyntaxError','ReferenceError','DatabaseError','AggregateError']);
const schemaBackfillName = /^schema\.[a-z0-9_]+(?:\.[a-z0-9_]+)*$/;
const validRoute = /^(?:\/[a-zA-Z0-9_:\-/.]+|\/|unmatched route)$/;
export const routeTemplate = (route: unknown) => typeof route === 'string' && route.length <= 200 && validRoute.test(route)
  ? route : 'unmatched route';

export class DiagnosticLogger implements LoggerService {
  private readonly ring = new Array<DiagnosticLog>(200);
  private offset = 0;
  private readonly overrides = new Map<ObservabilityLogLevel['component'],{level:ObservabilityLogLevel['level']; revision:bigint}>();

  levels() {
    return observabilityLogComponentSchema.options.map(component => ({component,level:this.minimum(component)}));
  }

  configure(items: (ObservabilityLogLevel & {revision:string})[]) {
    for (const {component,level,revision} of items) {
      const version = BigInt(revision);
      if (version >= (this.overrides.get(component)?.revision ?? 0n))
        this.overrides.set(component,{level,revision:version});
    }
  }

  private minimum(component: ObservabilityLogLevel['component']): ObservabilityLogLevel['level'] {
    return this.overrides.get(component)?.level ?? 'warn';
  }

  recentLogs() {
    return [...this.ring.slice(this.offset),...this.ring.slice(0,this.offset)].filter(Boolean).map(log => ({...log}));
  }

  protected emit(record: Omit<DiagnosticLog,'timestamp'>, traceId?: string) {
    if (priorities[record.level] < priorities[this.minimum(record.component)]) return;
    const log: DiagnosticLog = {timestamp:new Date().toISOString(), ...record};
    this.ring[this.offset] = log;
    this.offset = (this.offset+1) % this.ring.length;
    const stream = log.level==='error' || log.level==='warn' ? process.stderr : process.stdout;
    if (!stream.writableNeedDrain) stream.write(JSON.stringify(traceId ? {...log,traceId} : log) + '\n');
  }

  private framework(level: DiagnosticLog['level'], message: unknown, params: unknown[]) {
    const context = params[params.length-1];
    const component = contextComponents.get(context) ?? 'application';
    if (context === 'MailEnqueue' && typeof message === 'object' && message &&
        'event' in message && message.event === 'mail_bulk_projections_expired' &&
        'discarded' in message && typeof message.discarded === 'number' &&
        Number.isSafeInteger(message.discarded) && message.discarded > 0) {
      this.emit({level,component,event:message.event,discarded:message.discarded});
      return;
    }
    if (context === 'Backfills' && typeof message === 'object' && message &&
        'event' in message && message.event === 'backfill_portion_deferred' &&
        'job' in message && typeof message.job === 'string' && /^[a-z][a-z0-9._-]{0,99}$/.test(message.job)) {
      this.emit({level,component:'database',event:'backfill_portion_deferred',job:message.job,databaseFailure:'databaseTimeout'});
      return;
    }
    if (context === 'Backfills' && typeof message === 'object' && message &&
        'event' in message && message.event === 'backfill_portion_failed' &&
        'job' in message && typeof message.job === 'string' && /^[a-z][a-z0-9._-]{0,99}$/.test(message.job)) {
      const sqlState = 'code' in message && typeof message.code === 'string' && /^[0-9A-Z]{5}$/.test(message.code)
        ? message.code : undefined;
      this.emit({level,component:'database',event:'backfill_portion_failed',job:message.job,sqlState});
      return;
    }
    if (context === 'Backfills' && typeof message === 'object' && message && 'event' in message &&
        'job' in message && typeof message.job === 'string' && message.job.length <= 96 && schemaBackfillName.test(message.job)) {
      const {event,job} = message;
      if (event === 'schema_backfill_skipped' && 'reason' in message && message.reason === 'missing') {
        this.emit({level,component,event,job,reason:'missing'});
        return;
      }
      if (event === 'schema_backfill_retry' && 'retryAfterMs' in message &&
          typeof message.retryAfterMs === 'number' && Number.isInteger(message.retryAfterMs) &&
          message.retryAfterMs > 0 && message.retryAfterMs <= 30_000) {
        const sqlState = 'code' in message && typeof message.code === 'string' && /^[0-9A-Z]{5}$/.test(message.code)
          ? message.code : undefined;
        this.emit({level,component,event,job,sqlState,retryAfterMs:message.retryAfterMs,
          reason:sqlState ? 'database_error' : 'proof_conflict'});
        return;
      }
    }
    if (context === 'AiJobs' && typeof message === 'object' && message && 'event' in message &&
        message.event === 'ai_job_failed' && 'source' in message &&
        (message.source === 'provider' || message.source === 'taskcup' || message.source === 'action')) {
      const {source} = message;
      const feature = aiGenerationFeatureSchema.safeParse('feature' in message ? message.feature : undefined);
      const sqlState = 'code' in message && typeof message.code === 'string' && /^[0-9A-Z]{5}$/.test(message.code)
        ? message.code : undefined;
      const errorClass = 'errorClass' in message && typeof message.errorClass === 'string' && diagnosticErrors.has(message.errorClass)
        ? message.errorClass : 'Error';
      this.emit({level,component,event:'ai_job_failed',source,feature:feature.data,sqlState,
        errorClass:source==='provider'?'AiProviderFailure':source==='action'?'ApiError':errorClass});
      return;
    }
    if (context === 'API' && typeof message === 'object' && message && 'status' in message &&
        typeof message.status === 'number' && Number.isInteger(message.status) && message.status >= 400 && message.status <= 599) {
      const errorClass = 'errorClass' in message && typeof message.errorClass === 'string' && diagnosticErrors.has(message.errorClass)
        ? message.errorClass : undefined;
      const sqlState = 'code' in message && typeof message.code === 'string' && /^[0-9A-Z]{5}$/.test(message.code)
        ? message.code : undefined;
      const databaseFailure = 'databaseFailure' in message ? databaseFailures.find(value=>value === message.databaseFailure) : undefined;
      this.emit({level,component:databaseFailure ? 'database' : component,event:'request_failed',status:message.status,
        route:routeTemplate('route' in message ? message.route : undefined),errorClass,sqlState,databaseFailure});
      return;
    }
    if (context === 'ProjectSyncRecords' && typeof message === 'object' && message && 'errorCode' in message &&
        typeof message.errorCode === 'string' && /^[A-Z0-9_]{1,80}$/.test(message.errorCode)) {
      const remoteId = 'remoteId' in message && typeof message.remoteId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(message.remoteId)
        ? message.remoteId : undefined;
      this.emit({level,component,event:'project_record_rejected',remoteId,errorCode:message.errorCode});
      return;
    }
    if (context === 'OAuthClientDocuments' && typeof message === 'object' && message && 'errorCode' in message &&
        typeof message.errorCode === 'string' && /^[A-Z0-9_]{1,80}$/.test(message.errorCode) &&
        'host' in message && typeof message.host === 'string' && /^[a-z0-9.-]{1,253}$/.test(message.host)) {
      this.emit({level,component,event:'oauth_client_document_failed',host:message.host,errorCode:message.errorCode});
      return;
    }
    if (context === 'IssueTransferWorker' && typeof message === 'object' && message && 'jobId' in message &&
        typeof message.jobId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(message.jobId) &&
        'attempts' in message && typeof message.attempts === 'number' && Number.isSafeInteger(message.attempts) &&
        'errorCode' in message && typeof message.errorCode === 'string' && /^[A-Z_]{1,60}$/.test(message.errorCode)) {
      const sqlState = 'sqlState' in message && typeof message.sqlState === 'string' && /^[0-9A-Z]{5}$/.test(message.sqlState)
        ? message.sqlState : undefined;
      const inputCode = 'inputCode' in message && typeof message.inputCode === 'string' && /^[A-Z_]{1,60}$/.test(message.inputCode)
        ? message.inputCode : undefined;
      this.emit({level,component,event:'issue_transfer_retry',
        jobId:message.jobId,attempts:message.attempts,errorCode:message.errorCode,sqlState,inputCode});
      return;
    }
    this.emit({level,component,event:context==='NetworkPolicy' ? 'network_policy_bypass' : 'framework'});
  }

  log(message: unknown, ...params: unknown[]) { this.framework('info',message,params); }
  warn(message: unknown, ...params: unknown[]) { this.framework('warn',message,params); }
  error(message: unknown, ...params: unknown[]) { this.framework('error',message,params); }
  fatal(message: unknown, ...params: unknown[]) { this.framework('error',message,params); }
  debug(message: unknown, ...params: unknown[]) { this.framework('debug',message,params); }
  verbose(message: unknown, ...params: unknown[]) { this.framework('debug',message,params); }
}
