import { Inject, Injectable, Logger, StreamableFile } from '@nestjs/common';
import { Readable } from 'node:stream';
import type { PoolClient } from 'pg';
import { idSchema, type Actor, type ObservabilityExport } from '@taskcup/shared';
import { parse, type ActorRequest } from '../../core';
import { chargeRead } from '../../core/api-admission';
import { appendAudit, clientFamily } from '../../core/audit';
import { clientAddress } from '../../core/client-address';
import { csvHeader } from './csv';
import { exportVisibility } from './selection';
import { exportExpiryDays, ExportStore, missingExport, notReady, type JobGrant } from './store';

const batchSize = 200;
type DownloadJob = JobGrant & {state: ObservabilityExport['state']; project_ids: string[]; expired: boolean};

@Injectable()
export class ExportDownload {
  constructor(@Inject(ExportStore) private readonly store: ExportStore) {}

  private async requireRead(client: PoolClient, actor: Actor, id: string) {
    const {rows:[job]} = await client.query<DownloadJob>(`SELECT owner_id,credential_id,state,project_ids,
      coalesce(finished_at<statement_timestamp()-$3*interval '1 day',false) AS expired
      FROM observability_exports WHERE id=$1 AND owner_id=$2 FOR SHARE`,[id,actor.id,exportExpiryDays]);
    if (!job || job.expired) throw missingExport();
    const requestGrant = {owner_id:actor.id,credential_id:actor.token?.id ?? null};
    const reader = await this.store.liveReader(client,requestGrant,actor.sessionId);
    if (!reader || (job.credential_id && job.credential_id !== requestGrant.credential_id &&
        !await this.store.liveReader(client,job))) throw missingExport();
    if (job.state !== 'completed') throw notReady();
    return {job,reader};
  }

  private async prepare(req: ActorRequest, id: string) {
    const {actor} = req;
    const ip = await clientAddress(req);
    await this.store.db.transaction(async ({client}) => {
      await this.requireRead(client,actor,id);
      await appendAudit(client,{id},{
        action:'observability.export',actorId:actor.id,via:actor.token ? 'token' : 'session',
        credentialId:actor.token?.id ?? null,objectId:id,projectId:null,ip,
        userAgent:clientFamily(req.get('user-agent')),
        details:{method:req.method === 'HEAD' ? 'HEAD' : 'GET',route:'/admin/observability/exports/:exportId/download'},
      });
    });
  }

  async download(req: ActorRequest, value: string, signal: AbortSignal) {
    const id = parse(idSchema,value);
    await this.prepare(req,id);
    const chunks = req.method === 'HEAD' ? [] : await this.open(req,id,signal);
    return new StreamableFile(Readable.from(chunks,{signal,objectMode:false}),{
      type:'text/csv; charset=utf-8',disposition:'attachment; filename="taskcup-issues.csv"',
    }).setErrorHandler(() => req.res?.destroy()).setErrorLogger(() => {
      if (!signal.aborted) Logger.warn('BI export download was interrupted','Diagnostics');
    });
  }

  private async open(req: ActorRequest, id: string, signal: AbortSignal) {
    const chunks = this.rows(req,id,signal);
    if (!req.chargeReadQuota) return chunks;
    // Charge the first page before making a successful response irrevocable.
    const first = await chunks.next();
    return (async function* () {
      try {
        if (!first.done) yield first.value;
        yield* chunks;
      } finally {
        await chunks.return(undefined);
      }
    })();
  }

  private async *rows(req: ActorRequest, id: string, signal: AbortSignal) {
    let count = 0;
    try {
      yield* this.visibleRows(req,id,signal,received=>{count+=received;});
    } finally {
      if (count) await this.store.db.transaction(async tx=>{
        tx.publish({type:'security-detect.activity',payload:{id:req.actor.id,kind:'massExport',count}});
      });
    }
  }

  private async *visibleRows(req: ActorRequest, id: string, signal: AbortSignal, received:(count:number)=>void) {
    // Subsequent reads may lose authorization. In that case close the stream so the
    // recipient does not mistake a partial result for a fully downloaded file.
    let cursor: string | undefined;
    for (;;) {
      signal.throwIfAborted();
      const {ids,rows} = await chargeRead(req,()=>this.store.db.transaction(async ({client}) => {
        const {job,reader} = await this.requireRead(client,req.actor,id);
        const staged = await client.query<{issue_id: string}>(`SELECT issue_id FROM observability_export_issues
          WHERE export_id=$1 ${cursor ? 'AND issue_id>$3' : ''} ORDER BY issue_id LIMIT $2`,
          cursor ? [id,batchSize,cursor] : [id,batchSize]);
        const ids = staged.rows.map(row=>row.issue_id);
        if (!ids.length) return {ids,rows:[]};
        const scope = exportVisibility(this.store.access,reader,ids,job.project_ids);
        // A stale row can contain data from an issue's former project or security level.
        const {rows} = await client.query<{csv_row:string}>(`SELECT saved.csv_row ${scope.from}
          JOIN observability_export_issues saved ON saved.issue_id=i.id AND saved.source_project_id=i.project_id
            AND saved.source_security_level_id IS NOT DISTINCT FROM i.security_level_id
          ${scope.where} AND saved.export_id=$${scope.values.length+1}
            AND saved.issue_id=ANY(${scope.issueWindow}) AND saved.csv_row IS NOT NULL
          ORDER BY i.id`,[...scope.values,id]);
        return {ids,rows};
      }),{rows:value=>value.rows.length});
      signal.throwIfAborted();
      const content = rows.map(row=>row.csv_row).join('');
      if (!cursor || content) {
        received(rows.length);
        yield (cursor ? '' : csvHeader) + content;
      }
      if (ids.length < batchSize) return;
      cursor = ids.at(-1)!;
    }
  }
}
