import {Inject, Injectable} from '@nestjs/common';
import type {Actor} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService, ApiError, Database, type ActorRequest} from '../../core';
import {exportAccessChanged, type ExportAccessManifest} from './access-manifest';
import {requireLiveExportActor, sameExportAuthority} from './credential';
import {temporaryExport} from './files';
import {exportParts} from './job-worker';
import {ExportJobs, missingExportJob, type ExportJobRow} from './jobs';
import {IssueExports} from './service';

type Batch = {position: number; issue_ids: string[]; access_manifest: ExportAccessManifest | null};
class SourceAccessChanged extends Error {}

function requireAvailable(job: ExportJobRow) {
  if (job.error_code === 'EXPORT_ACCESS_CHANGED') throw exportAccessChanged();
  if (job.state !== 'completed') throw new ApiError(409, 'EXPORT_NOT_READY', 'The export file is not ready');
  if (!job.expires_at || job.expires_at.getTime() <= Date.now()) throw missingExportJob();
}

async function recheckSource<T>(check: () => Promise<T>) {
  try {
    return await check();
  } catch (error) {
    if (error instanceof ApiError && [401, 403, 404, 409].includes(error.getStatus())) throw new SourceAccessChanged();
    throw error;
  }
}

@Injectable()
export class ExportJobDownloads {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(ExportJobs) private readonly jobs: ExportJobs,
    @Inject(IssueExports) private readonly exports: IssueExports,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  async open(request: ActorRequest, id: string, signal: AbortSignal) {
    const actor = request.actor;
    const opened = await this.jobs.own(this.db.pool, actor, id);
    requireAvailable(opened);
    const file = await temporaryExport();
    try {
      await recheckSource(() => this.jobs.currentActor(this.db.pool, opened.actor_id, opened.credential));
      let size = 0;
      for await (const bytes of exportParts(this.db.pool, id)) {
        this.requireConnected(signal);
        size += bytes.length;
        await file.writeFile(bytes);
      }
      // Authorize in a fresh snapshot after staging the immutable bytes. Longer
      // copies cannot keep an earlier permission snapshot alive for delivery.
      await this.exports.readJobSnapshot(actor, signal, async client => {
        const job = await this.jobs.own(client, actor, id);
        requireAvailable(job);
        if (size !== Number(job.file_bytes)) throw new SourceAccessChanged();
        const reader = await recheckSource(async () => this.exports.jobReader(client,
          await this.jobs.currentActor(client, job.actor_id, job.credential), job.request.filterId));
        const requestReader = await this.exports.jobReader(client, actor, job.request.filterId);
        await this.verify(client, job, reader, requestReader);
      });
      await requireLiveExportActor(this.access, request, 'export.jobs');
      await recheckSource(() => this.jobs.currentActor(this.db.pool, opened.actor_id, opened.credential));
      requireAvailable(await this.jobs.own(this.db.pool, actor, id));
      this.requireConnected(signal);
      return {file, format: opened.request.format, filename: opened.filename!, scope: opened.layout!.scope, rows: opened.total ?? 0};
    } catch (error) {
      await file.close();
      if (error instanceof SourceAccessChanged) {
        await this.jobs.invalidate(id);
        throw exportAccessChanged();
      }
      throw error;
    }
  }

  private requireConnected(signal: AbortSignal) {
    if (signal.aborted) throw new ApiError(499, 'CLIENT_CLOSED_REQUEST', 'The client closed the request');
  }

  private async verify(client: PoolClient, job: ExportJobRow, reader: Actor, requestReader: Actor) {
    const sameAuthority = sameExportAuthority(reader, requestReader);
    let position = -1;
    let verified = 0;
    for (;;) {
      const {rows} = await client.query<Batch>(`
        SELECT position,issue_ids,access_manifest FROM issue_export_batches
        WHERE job_id=$1 AND position>$2 ORDER BY position LIMIT 16`, [job.id, position]);
      if (!rows.length) break;
      const manifests = rows.flatMap(row => row.access_manifest ? [row.access_manifest] : []);
      if (manifests.length !== rows.length) throw new SourceAccessChanged();
      const ids = rows.flatMap(row => row.issue_ids);
      await recheckSource(() => this.exports.checkJobAccess(client, reader, ids, manifests));
      if (!sameAuthority) await this.exports.checkJobAccess(client, requestReader, ids, manifests);
      position = rows.at(-1)!.position;
      verified += ids.length;
    }
    if (verified !== job.total) throw new SourceAccessChanged();
  }
}
