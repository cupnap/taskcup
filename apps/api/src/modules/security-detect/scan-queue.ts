import {Inject,Injectable,Logger} from '@nestjs/common';
import {retryableScanReasons,type Actor,type DetectionEvidence,type DetectionUnscanned} from '@taskcup/shared';
import {AccessService,ApiError,Database,wakeWorkOnCommit,type Transaction} from '../../core';
import {positiveSetting} from '../../core/token-admission';
import {fairQueueCtes} from '../../core/fair-queue';
import {TransferWorker} from '../../core/transfer-worker';
import {IssueAttachments} from '../issues';
import {missingAlert} from './alerts';
import {activeRules,classifyText,timedOut,type Labels} from './classify';
import {existingRuleIds,recordDlpFinding} from './dlp';
import {documentScanLimit,extractDocument} from './extract/extract';
import {recognizeImage} from './ocr';
import {characterBoundary,sniff,textAfterPrefix,type Encoding} from './scan-text';
import {SecurityDetectSettings,type Connection} from './settings';
import {storedText,type StoredText} from './stored-text';

type Job = {
  attachment_id:string;issue_id:string;project_id:string;actor_id:string|null;source_id:string;source_at:string;
  format:'text'|'document'|'image'|null;encoding:Encoding|null;position:string;tail:string;
  extracted:string|null;labels:Labels;rule_ids:string[];spent_ms:number;lease_until:string;extractor_failures:number;failures:number;
  replaces_source_id:string|null;
};
type Claim = (Job | {attachment_id:null}) & {chosen_project:string};
type Progress = Partial<Pick<Job,'format'|'encoding'|'labels'|'rule_ids'>> & {
  tail?:StoredText;extracted?:StoredText;
  position?:number;done?:boolean;reason?:DetectionUnscanned;pages?:DetectionEvidence['pages'];
  delayMs?:number;extractorFailures?:number;
};
export type ScanTarget = {
  attachmentId:string;issueId:string;projectId:string;actorId:string|null;sourceId:string;sourceAt:string;retroscanId?:string;restart?:boolean;
};
type ScanOutcome = {reason:DetectionUnscanned|null;pages_checked:number|null;pages_total:number|null;format:Job['format']};
type File = Awaited<ReturnType<IssueAttachments['openFile']>>;
const chunkBytes = 131_072;
const overlapChars = 4096;
const sampleBytes = 8192;
const extractorDelaysMs = [1000,15_000,60_000,300_000];
const failureDelayMs = 30_000;
const maximumFailures = 3;
const pollMs = 250;
const attachmentWork = 'security-detect.attachment';
export const retroscanWork = 'security-detect.retroscan';
// Errors in the data itself (an unstorable value, an oversized row) do not go away on a retry.
const permanent = (error:unknown) => !!error && typeof error==='object' && 'code' in error &&
  typeof error.code==='string' && /^(?:22|23|54)/.test(error.code);
const scanTable = 'security_detect_attachment_scans';
const due = (alias:string) => `${alias}.status='queued' AND ${alias}.ready_at<=statement_timestamp()`;
const attachmentQueue = fairQueueCtes({
  table:scanTable,owners:'security_detect_scan_owners',ownerColumn:'project_id',
  dispatchSequence:'security_detect_scan_dispatch',skipLockedOwner:true,turns:true,
  ownerAvailable:'o.project_id <> ALL($1::uuid[])',
  // Keep the head lookup correlated to the owner even before autovacuum has analyzed a new backlog.
  // Recheck the live lease on the selected row when it is locked by the dispatcher.
  ready:`${due('j')} AND (j.lease_until IS NULL OR j.lease_until<clock_timestamp())
    AND j.attachment_id=(
      SELECT head.attachment_id FROM ${scanTable} head WHERE head.project_id=o.project_id AND ${due('head')}
        AND (head.lease_until IS NULL OR head.lease_until<statement_timestamp())
      ORDER BY head.ready_at,head.attachment_id LIMIT 1
    )`,
  orderBy:'j.ready_at,j.attachment_id',
});

// Writers of a project's scans lock its owner row first, like an enqueue does: the database moves
// the project's turn after each statement, and one lock order keeps the two from deadlocking.
async function lockScanTurn(client:Connection,projectId:string) {
  await client.query('SELECT FROM security_detect_scan_owners WHERE project_id=$1 FOR UPDATE',[projectId]);
}

// The owner row is locked until the scan is committed, so a worker that finds the project idle
// cannot remove its owner in between and strand the new scan.
export async function lockScanOwners(client:Connection,projectIds:readonly string[]) {
  for (const projectId of [...new Set(projectIds)].sort()) await client.query(`INSERT INTO security_detect_scan_owners(project_id) VALUES($1)
    ON CONFLICT (project_id) DO UPDATE SET last_dispatch=security_detect_scan_owners.last_dispatch WHERE false`,[projectId]);
}

// Idle owners leave the turn order, so choosing the next project only walks projects with work.
// Rows locked by a concurrent enqueue are skipped; the check runs after the lock, on a fresh snapshot.
export async function releaseIdleScanOwners(client:Connection,projectIds?:readonly string[]) {
  const {rows} = await client.query<{project_id:string}>(`SELECT o.project_id FROM security_detect_scan_owners o
    WHERE ($1::uuid[] IS NULL OR o.project_id=ANY($1::uuid[]))
      AND NOT EXISTS (SELECT FROM security_detect_attachment_scans s WHERE s.project_id=o.project_id AND s.status='queued')
    ORDER BY o.project_id LIMIT 1000 FOR UPDATE OF o SKIP LOCKED`,[projectIds ?? null]);
  if (!rows.length) return 0;
  const {rowCount} = await client.query(`DELETE FROM security_detect_scan_owners o WHERE o.project_id=ANY($1::uuid[])
    AND NOT EXISTS (SELECT FROM security_detect_attachment_scans s WHERE s.project_id=o.project_id AND s.status='queued')`,
  [rows.map(row=>row.project_id)]);
  return rowCount ?? 0;
}

export async function enqueueAttachmentScan(client:Connection,target:ScanTarget) {
  await lockScanOwners(client,[target.projectId]);
  // A retroscan rereads a finished file from the start with the current rules.
  // Reading an unchecked file again revises the alert its earlier scan is named by, whoever asked for it.
  const {rowCount} = await client.query(`INSERT INTO security_detect_attachment_scans AS s
      (attachment_id,issue_id,project_id,actor_id,source_id,source_at,retroscan_id)
    VALUES($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT (attachment_id) DO UPDATE SET status='queued',reason=NULL,format=NULL,encoding=NULL,position=0,tail='',
      extracted=NULL,labels='{}',rule_ids='{}',spent_ms=0,extractor_failures=0,failures=0,pages_checked=NULL,pages_total=NULL,
      lease_until=NULL,source_id=excluded.source_id,source_at=excluded.source_at,
      retroscan_id=excluded.retroscan_id,replaces_source_id=CASE WHEN $8 OR s.status='unscanned' THEN s.source_id END,issue_id=excluded.issue_id,project_id=excluded.project_id,actor_id=excluded.actor_id,
      ready_at=statement_timestamp(),updated_at=statement_timestamp()
    WHERE (excluded.retroscan_id IS NOT NULL OR $8) AND s.status<>'queued'`,
  [target.attachmentId,target.issueId,target.projectId,target.actorId,target.sourceId,target.sourceAt,target.retroscanId ?? null,target.restart ?? false]);
  if (target.retroscanId) await client.query(
    'INSERT INTO security_detect_retroscan_attachments(retroscan_id,attachment_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
    [target.retroscanId,target.attachmentId],
  );
  if (rowCount) wakeWorkOnCommit(client,attachmentWork);
}

// Each turn reads one bounded slice of one file. Projects take turns, so a large upload in
// one project does not hold back scans elsewhere; a restart resumes from the saved position.
@Injectable()
export class AttachmentScanQueue extends TransferWorker {
  private readonly sliceMs = positiveSetting('SECURITY_DETECT_SCAN_SLICE_MS',400);
  private readonly maximumBytes = documentScanLimit();
  private readonly budgetMs = positiveSetting('SECURITY_DETECT_SCAN_BUDGET_MS',30_000);

  constructor(@Inject(Database) private readonly db:Database,@Inject(IssueAttachments) private readonly attachments:IssueAttachments,
    @Inject(SecurityDetectSettings) private readonly settings:SecurityDetectSettings,@Inject(AccessService) private readonly access:AccessService) {
    super({busyMs:0,idleMs:pollMs,maxIdleMs:5000,retryMs:1000,wakeOn:{db,queue:attachmentWork}});
  }

  protected transferFailed() { Logger.warn('Could not advance an attachment scan','SecurityDetect'); }

  protected async transferBatch() {
    if (await this.advance()) return true;
    const {rows:[next]} = await this.db.pool.query<{waitMs:number|null}>(`
      SELECT extract(epoch FROM min(ready_at)-statement_timestamp())::float8*1000 AS "waitMs"
      FROM security_detect_attachment_scans WHERE status='queued' AND ready_at<=statement_timestamp()+interval '10 seconds'`);
    return next?.waitMs==null ? false : {idleUntil:Math.max(pollMs,next.waitMs)};
  }

  retry(actor:Actor,attachmentId:string) {
    return this.db.transaction(async ({client})=>{
      const {rows:[scan]} = await client.query<{
        status:string;reason:DetectionUnscanned|null;issue_id:string;project_id:string;author_id:string;
        source_id:string;source_at:string;
      }>(`SELECT s.status,s.reason,i.id AS issue_id,i.project_id,a.author_id,gen_random_uuid() AS source_id,statement_timestamp()::text AS source_at
        FROM security_detect_attachment_scans s JOIN issue_attachments a ON a.id=s.attachment_id JOIN issues i ON i.id=a.issue_id
        WHERE a.id=$1 AND i.deleted_at IS NULL FOR UPDATE OF s`,[attachmentId]);
      if (!scan || !await this.access.can(actor,'issue.view',{projectId:scan.project_id,issueId:scan.issue_id},client,'read')) throw missingAlert();
      if (scan.status!=='unscanned' || !scan.reason || !retryableScanReasons.includes(scan.reason))
        throw new ApiError(409,'DLP_SCAN_NOT_RETRYABLE','Only a scan that failed, ran out of time or found the document reader unavailable can be restarted');
      if (!(await this.settings.activePolicy(client))?.dlpEnabled)
        throw new ApiError(409,'DLP_DISABLED','Enable content scanning before restarting a scan');
      await enqueueAttachmentScan(client,{attachmentId,issueId:scan.issue_id,projectId:scan.project_id,actorId:scan.author_id,
        sourceId:scan.source_id,sourceAt:scan.source_at,restart:true});
      return {id:attachmentId};
    });
  }

  async advance(signal:AbortSignal=this.transferSignal) {
    const job = await this.claim();
    if (!job) return false;
    const begin = performance.now();
    let progress:Progress;
    try {
      progress = await this.slice(job,signal);
    } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof ApiError && error.getStatus()===404) progress = {done:true,reason:await this.missingReason(job.attachment_id)};
      else return this.failed(job,error,Math.ceil(performance.now()-begin));
    }
    const spent = job.spent_ms+(progress.delayMs ? 0 : Math.ceil(performance.now()-begin));
    if (!progress.done && !progress.delayMs && spent>this.budgetMs) progress = {...progress,done:true,reason:'timeout'};
    try {
      await this.save(job,progress,spent);
    } catch (error) {
      if (signal.aborted) throw error;
      return this.failed(job,error,spent-job.spent_ms,progress);
    }
    return true;
  }

  // A file removed with its attachment was deleted; a file lost from storage while the attachment
  // still exists cannot be read, and that is reported like any unreadable file.
  private async missingReason(attachmentId:string):Promise<DetectionUnscanned> {
    const {rowCount} = await this.db.pool.query('SELECT FROM issue_attachments WHERE id=$1',[attachmentId]);
    return rowCount ? 'parseError' : 'deleted';
  }

  // A slice or its result that cannot be stored ends as a scan error with an alert. Only
  // failures that can pass, such as a lost connection, are retried, and only a few times.
  private async failed(job:Job,error:unknown,spentMs:number,progress?:Progress) {
    Logger.warn('Attachment scan failed: '+(error instanceof Error ? error.message : String(error)),'SecurityDetect');
    if (permanent(error) || job.failures+1>=maximumFailures) {
      // Labels found before the failure are kept when they can be; the text that failed is not.
      const found = {labels:progress?.labels,rule_ids:progress?.rule_ids};
      await this.save(job,{done:true,reason:'scanError',...found},job.spent_ms+spentMs)
        .catch(()=>this.save(job,{done:true,reason:'scanError'},job.spent_ms+spentMs));
      return true;
    }
    await this.db.transaction(async ({client})=>{
      await lockScanTurn(client,job.project_id);
      await client.query(`UPDATE security_detect_attachment_scans SET lease_until=NULL,failures=failures+1,
        ready_at=statement_timestamp()+$3*interval '1 millisecond' WHERE attachment_id=$1 AND lease_until=$2`,
      [job.attachment_id,job.lease_until,failureDelayMs]);
    });
    return true;
  }

  private async claim() {
    const blocked:string[] = [];
    for (;;) {
      const {rows:[job]} = await this.db.pool.query<Claim>(`WITH ${attachmentQueue}, claimed AS (
        UPDATE ${scanTable} s SET lease_until=statement_timestamp()+interval '2 minutes',
          ready_at=statement_timestamp()+interval '2 minutes'
        FROM next WHERE s.attachment_id=next.attachment_id
        RETURNING s.attachment_id,s.issue_id,s.project_id,s.actor_id,s.source_id,s.source_at::text,s.format,s.encoding,
          s.position::text,s.tail,s.extracted,s.labels,s.rule_ids,s.spent_ms,s.lease_until::text,s.extractor_failures,s.failures,s.replaces_source_id
      ) SELECT claimed.*,o.project_id AS chosen_project FROM next_owner o LEFT JOIN claimed USING (project_id)`,[blocked]);
      if (!job || job.attachment_id!==null) return job;
      // A concurrent write can lock the head after its indexed lookup. Let other projects take a turn.
      blocked.push(job.chosen_project);
    }
  }

  private async slice(job:Job,signal:AbortSignal):Promise<Progress> {
    const deadline = performance.now()+this.sliceMs;
    if (job.format==='document' || job.format==='image') return this.classifyStored(job,deadline,await activeRules(this.db.pool));
    let file:File|undefined;
    try {
      file = await this.attachments.openFile(job.attachment_id,signal);
      if (!job.format) {
        const kind = sniff(await file.read(0,Math.min(sampleBytes,file.size)));
        if (kind.format==='unsupported') return {done:true,reason:'unsupportedType'};
        if (kind.format!=='text') return await this.extract(job,file,kind.format,signal);
        job = {...job,format:'text',encoding:kind.encoding,position:String(kind.skip)};
      }
      return await this.classifyFile(job,file,deadline,await activeRules(this.db.pool));
    } finally {
      await file?.close();
    }
  }

  private async extract(job:Job,file:File,format:'document'|'image',signal:AbortSignal):Promise<Progress> {
    if (file.size>this.maximumBytes) return {done:true,reason:'tooLarge'};
    const bytes = await file.read(0,file.size);
    if (format==='image') {
      const result = await recognizeImage(this.db,job.project_id,bytes,signal);
      if ('retryAfterMs' in result) return {delayMs:result.retryAfterMs};
      if ('reason' in result) return {done:true,reason:result.reason};
      return {format,extracted:storedText(result.text),position:0};
    }
    const result = await extractDocument(bytes,signal);
    if ('reason' in result) {
      if (result.reason==='extractorUnavailable') {
        const delayMs = extractorDelaysMs[job.extractor_failures];
        return delayMs ? {delayMs,extractorFailures:job.extractor_failures+1} : {done:true,reason:result.reason};
      }
      // A text upload that merely starts like a document is still read as text, with the mark kept.
      if (result.reason==='parseError' || result.reason==='unsupportedType') {
        const text = textAfterPrefix(bytes.subarray(0,sampleBytes));
        if (text) return {format:'text',encoding:text.encoding,position:text.skip,reason:result.reason};
      }
      return {done:true,reason:result.reason};
    }
    // Guard reads pictures only when image recognition is on; then the ones inside documents are marked as not read.
    const images = result.images && (await this.settings.activePolicy(this.db.pool))?.ocrEnabled ? 'imagesUnchecked' : undefined;
    return {format,extracted:storedText(result.text),position:0,pages:result.pages,
      reason:result.gap ?? (result.truncated ? 'tooLarge' : images)};
  }

  private async classifyFile(job:Job,file:File,deadline:number,rules:Awaited<ReturnType<typeof activeRules>>):Promise<Progress> {
    const limit = Math.min(file.size,this.maximumBytes);
    let position = Number(job.position);
    let tail = storedText(job.tail);
    const labels = new Set(job.labels);
    const ruleIds = new Set(job.rule_ids);
    const decoder = () => new TextDecoder(job.encoding!);
    while (position<limit) {
      const remaining = deadline-performance.now();
      if (remaining<1) break;
      const raw = await file.read(position,Math.min(chunkBytes,limit-position));
      if (!raw.length) throw Error('Unexpected end of attachment');
      const final = position+raw.length>=limit;
      const bytes = raw.subarray(0,characterBoundary(raw,job.encoding!,final));
      const text = tail+decoder().decode(bytes);
      const found = await classifyText(this.db,text,{builtin:true,rules,budgetMs:remaining});
      if (found===timedOut) {
        // A piece that cannot finish within a whole slice is reported instead of retried forever.
        if (remaining>=this.sliceMs*0.9) return {format:'text',encoding:job.encoding,position,tail,labels:[...labels],
          rule_ids:[...ruleIds],done:true,reason:'timeout'};
        break;
      }
      found.labels.forEach(label=>labels.add(label));
      found.ruleIds.forEach(id=>ruleIds.add(id));
      position += bytes.length;
      tail = storedText(text.slice(-overlapChars));
    }
    const done = position>=limit;
    return {format:'text',encoding:job.encoding,position,tail,labels:[...labels],rule_ids:[...ruleIds],done,
      reason:done && file.size>limit ? 'tooLarge' : undefined};
  }

  private async classifyStored(job:Job,deadline:number,rules:Awaited<ReturnType<typeof activeRules>>):Promise<Progress> {
    const text = job.extracted ?? '';
    let position = Number(job.position);
    const labels = new Set(job.labels);
    const ruleIds = new Set(job.rule_ids);
    while (position<text.length) {
      const remaining = deadline-performance.now();
      if (remaining<1) break;
      const piece = text.slice(Math.max(0,position-overlapChars),position+chunkBytes);
      const found = await classifyText(this.db,piece,{builtin:true,rules,budgetMs:remaining});
      if (found===timedOut) {
        if (remaining>=this.sliceMs*0.9) return {position,labels:[...labels],rule_ids:[...ruleIds],done:true,reason:'timeout'};
        break;
      }
      found.labels.forEach(label=>labels.add(label));
      found.ruleIds.forEach(id=>ruleIds.add(id));
      position += chunkBytes;
    }
    return {position:Math.min(position,text.length),labels:[...labels],rule_ids:[...ruleIds],done:position>=text.length};
  }

  private save(job:Job,progress:Progress,spent:number) {
    return this.db.transaction(async tx=>{
      await lockScanTurn(tx.client,job.project_id);
      const {rows:[saved]} = await tx.client.query<ScanOutcome & {status:string}>(`UPDATE security_detect_attachment_scans SET
          reason=coalesce($4,reason),
          status=CASE WHEN NOT $3 THEN 'queued' WHEN coalesce($4,reason) IS NULL THEN 'scanned' ELSE 'unscanned' END,
          format=coalesce($5,format),encoding=coalesce($6,encoding),position=coalesce($7,position),tail=coalesce($8,tail),
          extracted=CASE WHEN NOT $3 THEN coalesce($9,extracted) END,labels=coalesce($10,labels),rule_ids=coalesce($11,rule_ids),
          spent_ms=least($12,2147483647),extractor_failures=coalesce($13,extractor_failures),failures=0,
          ready_at=statement_timestamp()+coalesce($14,0)*interval '1 millisecond',lease_until=NULL,
          pages_checked=CASE WHEN $4='timeout' THEN NULL ELSE coalesce($15,pages_checked) END,
          pages_total=CASE WHEN $4='timeout' THEN NULL ELSE coalesce($16,pages_total) END,updated_at=statement_timestamp()
        WHERE attachment_id=$1 AND lease_until=$2::timestamptz RETURNING status,reason,format,pages_checked,pages_total`,
      [job.attachment_id,job.lease_until,progress.done ?? false,progress.reason ?? null,progress.format ?? null,progress.encoding ?? null,
        progress.position ?? null,progress.tail ?? null,progress.extracted ?? null,progress.labels ?? null,progress.rule_ids ?? null,spent,
        progress.extractorFailures ?? null,progress.delayMs ?? null,progress.pages?.checked ?? null,progress.pages?.total ?? null]);
      if (!saved || saved.status==='queued') return;
      await this.finish(tx,job,progress,saved);
    });
  }

  private async finish(tx:Transaction,job:Job,progress:Progress,{reason,format,pages_checked,pages_total}:ScanOutcome) {
    const labels = progress.labels ?? job.labels;
    // A rule deleted while the file was read no longer counts.
    const ruleIds = await existingRuleIds(tx.client,progress.rule_ids ?? job.rule_ids);
    const finding = !!(labels.length || ruleIds.length);
    const partial = format==='document' && (reason==='tooLarge' || reason==='embeddedDocument') ||
      format==='text' && (reason==='parseError' || reason==='unsupportedType');
    // A broken or encrypted document is cheaper for an attacker than one past the limits: both alert.
    const gap = reason==='extractorUnavailable' || reason==='timeout' || reason==='tooLarge' || reason==='limitsExceeded' ||
      reason==='scanError' || reason==='encrypted' || reason==='parseError' || partial;
    const {rowCount} = await tx.client.query(`UPDATE security_detect_retroscan_attachments SET finding=$2,unscanned=$3
      WHERE attachment_id=$1 AND finding IS NULL`,[job.attachment_id,finding,reason!==null]);
    if (rowCount) wakeWorkOnCommit(tx.client,retroscanWork);
    await releaseIdleScanOwners(tx.client,[job.project_id]);
    // A scan that repeats an unchecked one revises the alert of the scan it replaces, so the alert says what the file's mark says.
    const replaces = job.replaces_source_id;
    if (!finding && !gap && !replaces) return;
    // Switching checking off raises no new alerts, but an alert already raised still learns how its restarted scan ended.
    const policy = await this.settings.activePolicy(tx.client);
    const reportNew = !!policy?.dlpEnabled && (finding || gap && !(partial && !policy.alertOnPartialScan));
    if (!reportNew && !replaces) return;
    // The finding follows the attachment: its issue may have moved to another project or into the trash meanwhile.
    // A file removed after upload was still shared: the alert then names the issue it was uploaded to.
    const {rows:[current]} = await tx.client.query<{issue_id:string;project_id:string}>(`SELECT i.id AS issue_id,i.project_id
      FROM issues i WHERE i.id=coalesce((SELECT a.issue_id FROM issue_attachments a WHERE a.id=$1),$2)`,[job.attachment_id,job.issue_id]);
    const target = current ?? {issue_id:job.issue_id,project_id:job.project_id};
    await recordDlpFinding(tx,{id:job.source_id,at:job.source_at,actorId:job.actor_id,projectId:target.project_id,issueId:target.issue_id,
      commentId:null,fieldId:null,attachmentId:job.attachment_id,labels,ruleIds,unscanned:reason ?? undefined,
      pages:pages_checked!==null && pages_total!==null ? {checked:pages_checked,total:pages_total} : undefined,
      replaces,reportNew},policy?.windowMinutes ?? 0);
  }
}
