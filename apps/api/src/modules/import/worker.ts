import {HttpException,Inject,Injectable,Logger} from '@nestjs/common';
import type {ImportPreview,ImportProblem} from '@taskcup/shared';
import {AccessService,ApiError,Database,type Transaction} from '../../core';
import {IssueItemTransferQueue,temporaryIssueStorageFailure,type IssueTransferItemResult} from '../../core/issue-transfer-items';
import {attemptIssueTransfer,issueTransferBackoff} from '../../core/issue-transfer';
import {currentQueuedActor} from '../../core/queued-actor';
import {isTransactionTimeout} from '../../core/errors';
import {Retention} from '../../core/retention';
import {TransferWorker} from '../../core/transfer-worker';
import {completeImport,importWork,ImportJobs,type JobRow} from './jobs';
import {ImportParser} from './parser';
import type {ImportItem} from './preview';
import {Imports} from './service';
import {ImportWriter,type WriteResult} from './writer';
import {ImportAttachments} from './attachment';
import {ImportProviderConnections} from './provider-connections';
import {importFieldError} from './row-errors';
import {fileImportNamespace} from './source';
import {planImportSources} from './source-plan';
import {batchLength,batchSize,prepareWriteWindow,type IssueItem,type PreparedSources,type WriteWindow} from './writer-window';

type Work = JobRow & {item_count:number;next_item:number;write_window:WriteWindow|null};
type Attachment = Extract<ImportItem,{kind:'attachment'}>;
type Claim = {claim:string;attachment?:Attachment};
type WorkResult = Claim | {write:WriteResult} | {batch:{processed:number;created:number;skipped:number}} | {complete:true};
type WriteProgress = {window?:WriteWindow};
const logger = new Logger('ImportWorker');
const outageRetries = 13;
const retryBatchLimit = 64;
const pollMs = 150;
const connectionFailure = /^(?:ECONNREFUSED|ECONNRESET|EPIPE|ETIMEDOUT|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN)$/;

function narrowerBatchLimit(width:number) {
  if (width > retryBatchLimit) return retryBatchLimit;
  if (width > batchSize/2) return batchSize/2;
  return Math.floor(width/2);
}

function storageOutage(error:unknown) {
  if (!(error instanceof Error)) return false;
  const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined;
  return isTransactionTimeout(error) || temporaryIssueStorageFailure(code) || connectionFailure.test(code ?? '') ||
    /Connection terminated|connection timeout/i.test(error.message);
}

@Injectable()
export class ImportWorker extends TransferWorker {
  private readonly queue:IssueItemTransferQueue;
  // Provider downloads wait on the provider, so they have their own places beside file validations.
  private readonly validations = new Set<Promise<void>>();
  private readonly remoteValidations = new Set<Promise<void>>();
  private readonly downloads = new Set<Promise<void>>();
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(ImportParser) private readonly parser:ImportParser,
    @Inject(Imports) private readonly imports:Imports,
    @Inject(ImportJobs) private readonly jobs:ImportJobs,
    @Inject(ImportWriter) private readonly writer:ImportWriter,
    @Inject(ImportAttachments) private readonly attachments:ImportAttachments,
    @Inject(ImportProviderConnections) private readonly providers:ImportProviderConnections,
    @Inject(AccessService) private readonly access:AccessService,
  ) {
    super({busyMs:45,idleMs:pollMs,maxIdleMs:5000,retryMs:1000,wakeOn:{db,queue:importWork}});
    this.queue = new IssueItemTransferQueue(db,{
      table:'import_jobs',owners:'import_job_owners',dispatchSequence:'import_dispatch_order',
      lock:'import.jobs',quota:0,quotaCode:'IMPORT_JOB_LIMIT',ownerColumn:'owner_key',retryStorageFailures:true,
    });
  }

  protected override transferFailed() { logger.warn('Could not advance an import job'); }

  override async onModuleDestroy() {
    await super.onModuleDestroy();
    await Promise.all([...this.validations,...this.remoteValidations,...this.downloads]);
  }

  protected async transferBatch() {
    const pending:{job?:Work;value?:Claim} = {};
    const progress:WriteProgress = {};
    const fileFree = this.validations.size < 2;
    const remoteFree = this.remoteValidations.size < 2;
    const claimable = fileFree && remoteFree ? 'TRUE' : fileFree ? 'j.remote IS NULL' : remoteFree ? 'j.remote IS NOT NULL' : 'FALSE';
    const runnable = [
      `(j.report IS NOT NULL OR (${claimable}) AND NOT EXISTS (
        SELECT FROM import_jobs active WHERE active.owner_key=j.owner_key AND active.state='running'
          AND active.report IS NULL AND active.lease IS NOT NULL AND active.ready_at>statement_timestamp()
      ))`,
      this.downloads.size >= 2 ? `NOT EXISTS (SELECT 1 FROM import_job_rows r
        WHERE r.job_id=j.id AND r.ordinal=j.next_item AND r.value->>'kind'='attachment')` : 'TRUE',
    ];
    const worked = await this.queue.advance<Work>(
      (tx,job) => this.advance(tx,job,progress),
      async (tx,job,result) => {
        const outcome = result as IssueTransferItemResult<WorkResult>;
        if (outcome.value && 'claim' in outcome.value) {
          pending.job = job;
          pending.value = outcome.value;
        } else await this.record(tx,job,outcome,progress.window);
      },runnable.join(' AND '),this.limitIdle,
    );
    if (pending.job && pending.value) {
      const {claim,attachment} = pending.value;
      const work = attachment ? this.attach(pending.job,claim,attachment) : this.validate(pending.job,claim);
      const runningTasks = attachment ? this.downloads : pending.job.remote ? this.remoteValidations : this.validations;
      const running = work.catch(() => this.transferFailed()).finally(() => {
        runningTasks.delete(running);
        this.wake();
      });
      runningTasks.add(running);
    }
    return worked;
  }

  private async items(tx:Transaction,job:Work,from:number,limit:number) {
    const {rows} = await tx.client.query<{value:ImportItem}>(
      'SELECT value FROM import_job_rows WHERE job_id=$1 AND ordinal>=$2 AND ordinal<$3 ORDER BY ordinal LIMIT $4',
      [job.id,from,job.item_count,limit],
    );
    return rows.map(({value}) => value);
  }

  private async advance(tx:Transaction,job:Work,progress:WriteProgress):Promise<WorkResult> {
    if (!job.report) return this.claim(tx,job);
    const start = job.next_item;
    if (start >= job.item_count) return {complete:true};
    const saved = job.write_window;
    const batchLimit = saved?.batchLimit ?? batchSize;
    const offset = saved ? start-saved.start : -1;
    let entries = saved && offset >= 0 ? saved.entries.slice(offset) : [];
    const preparedSources:PreparedSources|undefined = entries.length ? undefined : new Map();
    const items = await this.items(tx,job,start,entries.length ? Math.max(1,batchLength(entries,batchLimit)) : batchSize);
    const [item] = items;
    if (!item) throw new ApiError(409,'IMPORT_ROW_MISSING','Prepared import row is unavailable');
    if (item.kind === 'attachment') return this.claim(tx,job,item);
    const actor = await this.writer.actor(tx,job);
    if (!entries.length) {
      entries = await prepareWriteWindow(tx,this.access,actor,job,items,preparedSources);
      progress.window = {start,entries,batchLimit};
    }
    let run = batchLength(entries,batchLimit);
    if (run && run < batchLimit && run === entries.length && start+run < job.item_count) {
      // Extend a series crossing the boundary by preparing just the newly loaded rows.
      const next = await this.items(tx,job,start+run,batchSize);
      entries.push(...await prepareWriteWindow(tx,this.access,actor,job,next,preparedSources));
      items.splice(run,items.length-run,...next);
      progress.window = {start,entries,batchLimit};
      run = batchLength(entries,batchLimit);
    }
    const first = entries[0];
    if (first && run > 1) {
      const candidates = items.slice(0,run);
      if (candidates.length !== run || !candidates.every((row):row is IssueItem => row.kind === 'issue'))
        throw new ApiError(409,'IMPORT_ROW_MISSING','Prepared import row is unavailable');
      const hasSources = entries.slice(0,run).some(entry => entry?.hasSource);
      const batch = await attemptIssueTransfer(this.db,tx,
        itemTx => this.writer.writeBatch(itemTx,actor,job,candidates,first.projectKey,hasSources,preparedSources),
        {lockMs:300,statementMs:1500});
      if (batch.ok) return {batch:batch.value};
      if (batch.sqlState === '57014' && (job.attempts || batchLimit < batchSize)) {
        // Keep the cursor at the first uncommitted row. A smaller batch gets its own queue turn.
        progress.window = {start,entries,batchLimit:narrowerBatchLimit(run)};
        return {batch:{processed:0,created:0,skipped:0}};
      }
      // Use the same width after the first timeout; a transient failure leaves the full width available.
      if (temporaryIssueStorageFailure(batch.sqlState))
        throw Object.assign(new Error('Import batch interrupted'),{code:batch.sqlState});
      entries.fill(null,0,run);
      progress.window = {start,entries,batchLimit};
    }
    return {write:await this.writer.write(tx,actor,job,item)};
  }

  private async claim(tx:Transaction,job:Work,attachment?:Attachment):Promise<Claim> {
    const {rows:[current]} = await tx.client.query<{lease:string}>(
      `UPDATE import_jobs SET state='running',lease=gen_random_uuid(),
        ready_at=clock_timestamp()+interval '5 minutes',updated_at=clock_timestamp(),attempts=least(attempts+$2,31)
       WHERE id=$1 RETURNING lease`,[job.id,Number(Boolean(attachment))],
    );
    return {claim:current!.lease,attachment};
  }

  private async attach(job:Work,lease:string,item:Attachment) {
    try {
      await this.attachments.transfer(job,item,lease,this.transferSignal,async tx => {
        await tx.client.query(
          `UPDATE import_jobs SET next_item=next_item+1,lease=NULL,attempts=0,ready_at=clock_timestamp(),
            updated_at=clock_timestamp() WHERE id=$1 AND lease=$2 AND state='running'`,[job.id,lease],
        );
      });
    } catch (error) {
      const api = error instanceof ApiError ? error : undefined;
      const state = error instanceof Error && 'code' in error && typeof error.code==='string' ? error.code : undefined;
      if (this.transferSignal.aborted || temporaryIssueStorageFailure(state) || (api && api.getStatus() >= 500 && job.attempts < 4)) {
        await this.db.pool.query(
          `UPDATE import_jobs SET lease=NULL,ready_at=clock_timestamp()+$3*interval '1 second'
           WHERE id=$1 AND lease=$2`,[job.id,lease,Math.min(15,2 ** job.attempts)],
        );
        return;
      }
      await this.db.transaction(async tx => {
        const {rows:[current]} = await tx.client.query<Work>(
          "SELECT * FROM import_jobs WHERE id=$1 AND lease=$2 AND state='running' FOR UPDATE",[job.id,lease],
        );
        if (!current) return;
        const code = api && (api.getResponse() as {error:{code:string}}).error.code;
        const errorCode = code === 'UNAUTHENTICATED' || code === 'IMPORT_ACCESS_REVOKED' ? code : 'IMPORT_ATTACHMENT_FAILED';
        await this.record(tx,current,{errorCode,events:[]});
      });
    }
  }

  private async validate(job:Work,lease:string) {
    const validation = new AbortController();
    const signal = AbortSignal.any([validation.signal,this.transferSignal]);
    let renewal:Promise<void>|undefined;
    const timer = setInterval(() => {
      if (renewal || signal.aborted) return;
      renewal = this.db.pool.query(
        `UPDATE import_jobs SET ready_at=clock_timestamp()+interval '5 minutes',updated_at=clock_timestamp()
         WHERE id=$1 AND lease=$2 AND state='running'`,[job.id,lease],
      ).then(result => { if (!result.rowCount) validation.abort(); },() => validation.abort())
        .finally(() => { renewal = undefined; });
    },15_000);
    timer.unref();
    try {
      const actor = await currentQueuedActor(this.db.pool,job.actor_id,job.project_id,job.credential);
      if (!actor) throw new ApiError(401,'UNAUTHENTICATED','Sign in required');
      await this.jobs.requireWrite(actor,job.project_id);
      if (job.remote) await this.providers.snapshot(job,lease,signal);
      const references = await this.imports.validationReferences(actor,job.project_id,
        job.options.format !== 'csv' || Boolean(job.options.mapping));
      const {maxUnpackedBytes:unpackedBytes,maxSheetRows:sheetRows} = await this.jobs.settings();
      const prepared = await this.parser.validate({kind:'file',id:job.id,lease,system:!job.project_id,
        databaseUrl:this.db.pool.options.connectionString,options:job.options,references,remote:Boolean(job.remote),
        limits:{unpackedBytes,sheetRows}},signal);
      const sourceNamespace = !job.remote && prepared.sourceNamespace
        ? fileImportNamespace(job.options.format,prepared.sourceNamespace) : null;
      const valid = prepared.report.valid;
      const plan = job.mode === 'preview' && valid ? await planImportSources(this.db,this.access,actor,
        {...job,source_namespace:sourceNamespace},lease,prepared.count,valid,signal) : undefined;
      await this.db.transaction(async tx => {
        await this.jobs.resumeActor(tx,job);
        const applied = await tx.client.query(
          `UPDATE import_jobs SET state=CASE WHEN mode='preview' THEN 'ready' ELSE 'running' END,
            lease=NULL,report=$3,source_values=$4,total=$5,item_count=$6,processed=$7,attempts=0,remote_checkpoint=NULL,
            source_namespace=$8,source_plan=$9,source_warnings=$10,
            ready_at=clock_timestamp(),updated_at=clock_timestamp()
           WHERE id=$1 AND lease=$2 AND state='running'`,
          [job.id,lease,prepared.report,JSON.stringify(prepared.sourceValues),prepared.report.total,
            prepared.count,job.mode === 'import' ? prepared.report.total-(prepared.report.valid ?? prepared.report.total) : 0,sourceNamespace,
            plan?.sourcePlan ?? null,plan && JSON.stringify(plan.samples)],
        );
        if (applied.rowCount) await tx.client.query('DELETE FROM import_file_chunks WHERE job_id=$1',[job.id]);
      });
    } catch (error) {
      const api = error instanceof ApiError ? error : undefined;
      const outage = error instanceof HttpException ? error.getStatus() >= 500 : storageOutage(error);
      const canRetry = !api || outage;
      const detail = api && (api.getResponse() as {error:{code:string;details?:{retryAfterSeconds?:number}}}).error;
      const code = detail?.code ?? 'IMPORT_VALIDATION_UNAVAILABLE';
      const suggestedDelay = detail?.details?.retryAfterSeconds;
      const limited = code === 'IMPORT_PROVIDER_RATE_LIMIT';
      const postpone = this.transferSignal.aborted || limited;
      const delay = limited && Number.isSafeInteger(suggestedDelay) ? Math.max(1,suggestedDelay!) : null;
      // An unavailable provider or database is waited out for about half an hour with the saved pages kept.
      const [retries,longestDelay] = outage ? [outageRetries,300] : [5,15];
      await this.db.transaction(async tx => {
        const {rows:[result]} = await tx.client.query<{state:string}>(
          `UPDATE import_jobs SET state=CASE WHEN $3 OR ($4 AND attempts<$7) THEN 'queued' ELSE 'failed' END,
            lease=NULL,error_code=CASE WHEN $3 OR ($4 AND attempts<$7) THEN NULL ELSE $5 END,
            attempts=attempts+CASE WHEN $3 THEN 0 ELSE 1 END,updated_at=clock_timestamp(),
            ready_at=clock_timestamp()+coalesce($6,least($8,${issueTransferBackoff}))*interval '1 second'
           WHERE id=$1 AND lease=$2 AND state='running' RETURNING state`,
          [job.id,lease,postpone,canRetry,code,delay,retries,longestDelay],
        );
        if (result?.state==='failed' && job.remote) {
          await tx.client.query('DELETE FROM import_remote_responses WHERE job_id=$1',[job.id]);
          await tx.client.query('DELETE FROM import_remote_visited WHERE job_id=$1',[job.id]);
          await tx.client.query('DELETE FROM import_file_chunks WHERE job_id=$1',[job.id]);
        }
      });
    } finally {
      clearInterval(timer);
      await renewal;
    }
  }

  private async record(tx:Transaction,job:Work,result:IssueTransferItemResult<WorkResult>,window?:WriteWindow) {
    if (result.value && 'batch' in result.value) {
      const {processed,created,skipped} = result.value.batch;
      await tx.client.query(
        `UPDATE import_jobs SET state='running',next_item=next_item+$2,processed=processed+$2,created=created+$3,
          skipped=skipped+$4,write_window=coalesce($5,write_window),attempts=0,
          ready_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1`,
        [job.id,processed,created,skipped,window],
      );
      return;
    }
    if (result.value && 'complete' in result.value) {
      await this.finish(tx,job,'completed');
      return;
    }
    if (result.errorCode === 'UNAUTHENTICATED' || result.errorCode === 'IMPORT_ACCESS_REVOKED') {
      await this.finish(tx,job,'failed',result.errorCode);
      return;
    }
    const write = result.value && 'write' in result.value ? result.value.write : undefined;
    let report:ImportPreview|undefined;
    let isIssue = write?.kind === 'issue';
    if (result.errorCode && job.report) {
      const {rows:[item]} = await tx.client.query<{line:number;kind:ImportItem['kind']}>(
        "SELECT line,value->>'kind' AS kind FROM import_job_rows WHERE job_id=$1 AND ordinal=$2",[job.id,job.next_item],
      );
      if (item) {
        isIssue = item.kind === 'issue';
        const section:ImportProblem['section'] = item.kind === 'project' || item.kind === 'role' ? 'projects' :
          item.kind === 'user' ? 'users' : item.kind === 'link' ? 'links' : undefined;
        const failure = importFieldError(result.errorCode);
        const code:ImportProblem['code'] = failure.code === 'FORBIDDEN' ? 'NOT_ALLOWED' :
          failure.code === 'NOT_FOUND' ? 'UNKNOWN_REFERENCE' : failure.code === 'CONFLICT' ? 'CONFLICT' : 'WRITE_FAILED';
        const problem:ImportProblem = {row:item.line,section,code,
          field:failure.field ?? (item.kind === 'attachment' ? 'attachments' : item.kind === 'issueLink' ? 'links' : undefined)};
        await tx.client.query(
          'INSERT INTO import_job_problems(job_id,ordinal,problem) VALUES($1,$2,$3)',
          [job.id,job.report.problemCount,problem],
        );
        report = {...job.report,problemCount:job.report.problemCount+1,problems:[...job.report.problems,problem].slice(0,100)};
      }
    }
    await tx.client.query(
      `UPDATE import_jobs SET state='running',lease=NULL,next_item=next_item+1,processed=processed+$2,
        created=created+$3,skipped=skipped+$4,report=coalesce($5,report),updated=updated+$6,write_window=coalesce($7,write_window),attempts=0,
        ready_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1`,
      [job.id,Number(isIssue),Number(isIssue && write?.outcome === 'created'),Number(isIssue && write?.outcome === 'skipped'),report,
        Number(isIssue && write?.outcome === 'updated'),window],
    );
  }

  private async finish(tx:Transaction,job:Work,state:'completed'|'failed',errorCode?:string) {
    await tx.client.query(
      "UPDATE import_jobs SET state=$2,lease=NULL,error_code=$3,write_window=NULL,updated_at=clock_timestamp() WHERE id=$1",[job.id,state,errorCode],
    );
    completeImport(tx,job,state);
  }
}

@Injectable()
export class ImportRetention extends Retention {
  protected override readonly batchSize = 20;
  constructor(@Inject(Database) private readonly db:Database) { super(); }

  async purge() {
    const result = await this.db.pool.query(
      `WITH expired AS (
        SELECT id FROM import_jobs WHERE (state IN ('completed','cancelled','failed','ready')
          AND updated_at<statement_timestamp()-interval '30 days')
          OR (state='uploading' AND updated_at<statement_timestamp()-interval '1 hour')
        ORDER BY updated_at,id LIMIT 20 FOR UPDATE SKIP LOCKED
       ) DELETE FROM import_jobs WHERE id IN (SELECT id FROM expired)`,
    );
    return result.rowCount;
  }
}
