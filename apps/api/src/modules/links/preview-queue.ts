import {Inject, Injectable, Logger} from '@nestjs/common';
import type {PoolClient} from 'pg';
import {ApiError, Database} from '../../core';
import {OutboundClient, type OutboundDestinations} from '../../core/outbound';
import {
  claimFairQueue, fairQueueLeaseCanStart, lockFairQueueLease, releaseFairQueueLease, type FairQueueClaim,
} from '../../core/fair-queue';
import {siteFeatureEnabled} from '../../core/site-settings';
import {positiveSetting} from '../../core/token-admission';
import {TransferWorker} from '../../core/transfer-worker';
import {previewQueue, previewWork} from './preview-cache';
import {externalPreview, type PreviewProgress, type PreviewResult} from './preview-metadata';
import {previewAllowance, previewEntriesFor} from './preview-destinations';
import {previewSettingsSnapshot} from './preview-settings';

type Connection = Pick<PoolClient, 'query'>;
type Checkpoint = {progress: PreviewProgress; version: number; entries: string[]; refused: boolean};
type Job = {key: string; url: string; attempts: number; cached: boolean; checkpoint: Checkpoint | null};
type Outcome =
  | {kind: 'store'; key: string; result: PreviewResult | null; missMs: number; settings?: number; refused: boolean; entries: string[]}
  | {kind: 'later'; delayMs: number; attempts: number; checkpoint: Checkpoint | null}
  | {kind: 'drop'}
  | {kind: 'keep'};

const timeoutMs = 5000;
const leaseMs = timeoutMs + 15000;
// How long a page without usable public metadata is not asked again.
const missMs = 15 * 60 * 1000;
const failedMs = 60 * 1000;
const pruneEveryMs = 60 * 1000;
const pollMs = 250;

class BudgetExhausted extends ApiError {
  constructor(readonly waitMs: number) {
    super(429, 'LINKS_PREVIEW_BUDGET', 'The preview request budget is exhausted for this minute');
  }
}

@Injectable()
export class LinkPreviewQueue extends TransferWorker {
  private readonly workers = Math.min(16, positiveSetting('LINKS_PREVIEW_WORKERS', 4));
  private readonly running = new Set<Promise<void>>();
  private claimFirst = false;
  private prunedAt = 0;
  private budgetUntil = 0;

  constructor(@Inject(Database) private readonly db: Database) {
    super({busyMs: 25, idleMs: pollMs, maxIdleMs: 5000, retryMs: 1000, wakeOn: {db, queue: previewWork}});
  }

  override async onModuleDestroy() {
    await super.onModuleDestroy();
    await Promise.all(this.running);
  }

  protected async transferBatch() {
    const vacancies = this.workers - this.running.size;
    if (!vacancies) return false;
    await this.prune();
    // Over the budget the worker rests until the window ends instead of claiming and deferring every job.
    const budgetWait = this.budgetUntil - Date.now();
    if (budgetWait > 0) return {idleUntil: budgetWait};
    if (!this.claimFirst) {
      const {rows: [next]} = await this.db.pool.query<{waitMs: number | null}>(
        `SELECT extract(epoch FROM min(greatest(next_ready_at,lease_until))-statement_timestamp())::float8*1000 AS "waitMs"
         FROM link_preview_owners WHERE next_ready_at<'infinity' AND next_ready_at<=statement_timestamp()+interval '10 seconds'`);
      if (next?.waitMs == null) return false;
      if (next.waitMs > 0) return {idleUntil: Math.max(pollMs, next.waitMs)};
    }

    let started = false;
    for (let slot = 0; slot < vacancies && !this.transferSignal.aborted && Date.now() >= this.budgetUntil; slot++) {
      const claim = await claimFairQueue(this.db.pool, previewQueue, leaseMs);
      this.claimFirst = Boolean(claim);
      if (!claim) break;
      started = true;
      const work = this.fetch(claim, this.transferSignal).catch(() => {
        Logger.warn('Could not advance a link preview', 'LinkPreviews');
      }).finally(() => {
        this.running.delete(work);
        this.wake();
      });
      this.running.add(work);
    }
    return started || {idleUntil: pollMs};
  }

  private async fetch(claim: FairQueueClaim, shutdown: AbortSignal) {
    const {rows: [job]} = await this.db.pool.query<Job>(
      `SELECT j.key,j.url,j.attempts,j.checkpoint,EXISTS (
         SELECT FROM link_previews p WHERE p.key=j.key AND p.route_tracked AND p.expires_at>statement_timestamp()) AS cached
       FROM link_preview_jobs j WHERE j.id=$1 AND j.owner_id=$2`, [claim.id, claim.ownerId]);
    const outcome = await this.outcome(claim, job, shutdown);
    try {
      await this.finish(claim, outcome);
    } catch (error) {
      // Metadata the database refuses must not keep the project's lease: the page counts as a miss.
      if (outcome.kind !== 'store' || !outcome.result) throw error;
      Logger.warn('Link preview metadata could not be stored', 'LinkPreviews');
      await this.finish(claim, {...outcome, result: null, missMs: failedMs});
    }
  }

  private async outcome(claim: FairQueueClaim, job: Job | undefined, shutdown: AbortSignal): Promise<Outcome> {
    if (!job) return {kind: 'keep'};
    if (shutdown.aborted) return {kind: 'keep'};
    if (!(await siteFeatureEnabled(this.db.pool, 'links'))) return {kind: 'drop'};
    // Another project's job for the same page may have filled the shared cache already.
    if (job.cached) return {kind: 'drop'};
    if (!(await fairQueueLeaseCanStart(this.db.pool, previewQueue, claim, timeoutMs + 1000))) return {kind: 'keep'};
    const saved = job.checkpoint && (await previewSettingsSnapshot(this.db.pool)).version === job.checkpoint.version
      ? job.checkpoint : null;
    const progress: PreviewProgress = saved?.progress ?? {};
    const hops = {version: saved?.version, unsent: 0, list: [] as readonly string[], entries: new Set(saved?.entries)};
    // Every hop (redirects, oEmbed endpoints) is checked against the current list and spends one request of the budget.
    const destinations: OutboundDestinations = {
      allow: async url => {
        const settings = await previewSettingsSnapshot(this.db.pool);
        if (hops.version !== undefined && hops.version !== settings.version)
          throw new ApiError(409, 'LINKS_PREVIEW_SETTINGS_CHANGED', 'Preview settings changed during the request');
        hops.version ??= settings.version;
        hops.list = settings.internalHosts;
        hops.unsent++;
        return previewAllowance(settings.internalHosts, url);
      },
      connecting: async (url, address, internal) => {
        hops.unsent--;
        const waitMs = await this.budget();
        if (waitMs > 0) throw new BudgetExhausted(waitMs);
        for (const entry of previewEntriesFor(hops.list, url, address, internal)) hops.entries.add(entry);
      },
    };
    const outbound = new OutboundClient(undefined, this.db.pool, destinations);
    const refused = () => hops.unsent > 0 || !!saved?.refused;
    const stored = (result: PreviewResult | null, missedMs: number): Outcome => ({
      kind: 'store', key: job.key, result, missMs: missedMs, settings: hops.version,
      // A refused hop or a hop admitted by a list entry makes the result depend on the preview list.
      refused: refused(), entries: [...hops.entries],
    });
    try {
      return stored(await externalPreview(outbound, job.url, AbortSignal.any([shutdown, AbortSignal.timeout(timeoutMs)]), progress), missMs);
    } catch (error) {
      if (shutdown.aborted) return {kind: 'keep'};
      const checkpoint = hops.version === undefined || !progress.next ? null :
        {progress, version: hops.version, entries: [...hops.entries], refused: refused()};
      if (error instanceof BudgetExhausted) {
        this.budgetUntil = Date.now() + error.waitMs;
        return {kind: 'later', delayMs: error.waitMs, attempts: job.attempts, checkpoint};
      }
      const retryable = !(error instanceof ApiError) || error.getStatus() >= 500;
      if (retryable && job.attempts < 2)
        return {kind: 'later', delayMs: 500 * 2 ** job.attempts, attempts: job.attempts + 1, checkpoint};
      return stored(null, retryable ? failedMs : missMs);
    }
  }

  // The administrator's per-minute ceiling on preview requests. Jobs over it wait for the next window.
  private async budget() {
    const {rows: [granted]} = await this.db.pool.query<{waitMs: number}>(
      `WITH cap AS (SELECT fetches_per_minute AS max FROM link_preview_settings WHERE singleton),
       spent AS (
         UPDATE link_preview_budget b SET
           window_start=CASE WHEN b.window_start<=statement_timestamp()-interval '1 minute' THEN statement_timestamp() ELSE b.window_start END,
           used=CASE WHEN b.window_start<=statement_timestamp()-interval '1 minute' THEN 1 ELSE b.used+1 END
         FROM cap WHERE b.singleton AND cap.max IS NOT NULL
           AND (b.window_start<=statement_timestamp()-interval '1 minute' OR b.used<cap.max)
         RETURNING 1)
       SELECT CASE WHEN cap.max IS NULL OR EXISTS (SELECT FROM spent) THEN 0 ELSE greatest(1,
         ceil(extract(epoch FROM b.window_start+interval '1 minute'-statement_timestamp())*1000))::int END AS "waitMs"
       FROM cap, link_preview_budget b WHERE b.singleton`);
    return granted?.waitMs ?? 0;
  }

  private finish(claim: FairQueueClaim, outcome: Outcome) {
    return this.db.transaction(async ({client}) => {
      if (!(await lockFairQueueLease(client, previewQueue, claim))) return;
      const version = outcome.kind === 'store' ? outcome.settings :
        outcome.kind === 'later' ? outcome.checkpoint?.version : undefined;
      let currentSettings = true;
      if (version !== undefined) {
        // Settings updates purge old metadata. Serialize both kinds of writes with those updates.
        const {rows: [current]} = await client.query<{version: number}>(
          'SELECT version FROM link_preview_settings WHERE singleton FOR SHARE');
        currentSettings = current?.version === version;
      }
      if (outcome.kind === 'store') {
        if (currentSettings) {
          await this.store(client, outcome);
          await client.query('DELETE FROM link_preview_jobs WHERE id=$1', [claim.id]);
        } else await client.query(
          'UPDATE link_preview_jobs SET ready_at=clock_timestamp(),attempts=0,checkpoint=NULL WHERE id=$1', [claim.id]);
      }
      if (outcome.kind === 'drop') await client.query('DELETE FROM link_preview_jobs WHERE id=$1', [claim.id]);
      if (outcome.kind === 'later') await client.query(
        `UPDATE link_preview_jobs SET ready_at=clock_timestamp()+$2::int * interval '1 millisecond',attempts=$3,checkpoint=$4 WHERE id=$1`,
        [claim.id, outcome.delayMs, outcome.attempts, currentSettings ? outcome.checkpoint : null]);
      await releaseFairQueueLease(client, previewQueue, claim);
    });
  }

  private async store(client: Connection, {key, result, missMs: missedMs, refused, entries}: Extract<Outcome, {kind: 'store'}>) {
    await client.query(
      `INSERT INTO link_previews(key,preview,expires_at,refused,entries,route_tracked)
       VALUES($1,$2::jsonb,statement_timestamp()+$3::int * interval '1 millisecond',$4,$5::text[],true)
       ON CONFLICT (key) DO UPDATE SET preview=excluded.preview,expires_at=excluded.expires_at,
         refused=excluded.refused,entries=excluded.entries,route_tracked=true`,
      [key, result ? JSON.stringify(result.preview) : null, Math.floor(result?.ttlMs ?? missedMs), refused, entries]);
  }

  private async prune() {
    if (Date.now() - this.prunedAt < pruneEveryMs) return;
    this.prunedAt = Date.now();
    await this.db.pool.query(`DELETE FROM link_previews WHERE key IN (
      SELECT key FROM link_previews WHERE expires_at<statement_timestamp()-interval '1 hour' ORDER BY expires_at LIMIT 1000)`);
  }
}
