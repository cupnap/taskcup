import {requireLiveMutationToken} from '../../core/token-admission';
import {Inject, Injectable} from '@nestjs/common';
import type {Actor, DomainEvent, IssueOpsArchiveJob, IssueOpsBulkArchive} from '@taskcup/shared';
import {AccessService, ApiError, Database, visibleIssues, wakeWorkOnCommit} from '../../core';
import {lockIssueConfiguration} from '../../core/issue-configuration';
import {IssueTransferWorker} from '../../core/issue-transfer';
import {currentQueuedActor, queueCredential, type QueuedCredential} from '../../core/queued-actor';
import {QueryService} from '../query';
import {IssueLifecycle} from './lifecycle';

type ArchiveSelection = {sql: string; values: readonly unknown[]; timeZone?: string; explicitCount?: number};
type ArchiveMove = {projectId: string};
const jobColumns = 'id,state,total,processed,archived,processed-archived AS skipped,error_code AS "errorCode"';
const missing = () => new ApiError(404, 'NOT_FOUND', 'Issue or archive job not found');

@Injectable()
export class IssueArchiveJobs {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(QueryService) private readonly query: QueryService,
  ) {}

  async enqueue(actor: Actor, projectId: string, input: IssueOpsBulkArchive, signal: AbortSignal) {
    if ('tql' in input) {
      if (!await this.access.can(actor,'query.search')) throw new ApiError(403,'FORBIDDEN','Search permission required');
      const selection = await this.query.matchSnapshot(actor, async (client,prepare) => {
        const plan = await prepare(input.tql);
        const {rows:[profile]} = await client.query<{timeZone:string}>(`
          SELECT current_setting('TimeZone') AS "timeZone"`);
        return {sql:plan.selectMatches('i.id,i.project_id,i.type_id'),values:plan.values,timeZone:profile!.timeZone};
      },signal);
      return this.queue(actor,projectId,selection);
    }
    const visible = visibleIssues(this.access,actor);
    return this.queue(actor,projectId,{
      sql:`SELECT i.id,i.project_id,i.type_id
        FROM (SELECT split_part(key,'-',1) AS project_key,split_part(key,'-',2)::int AS number
          FROM unnest($${visible.values.length+1}::text[]) AS input(key)) wanted
        JOIN projects p ON p.key=wanted.project_key
        LEFT JOIN issues current ON current.project_id=p.id AND current.number=wanted.number
        LEFT JOIN issue_ops_key_aliases previous ON previous.project_id=p.id AND previous.number=wanted.number
        JOIN (${visible.sql}) i ON i.id=coalesce(current.id,previous.issue_id)`,
      values:[...visible.values,input.keys],
      explicitCount:input.keys.length,
    });
  }

  private queue(actor: Actor, projectId: string, selection: ArchiveSelection) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.requireProject(actor,'issue-ops.archive',projectId,client);
      await requireLiveMutationToken(client,actor,projectId);
      if (selection.timeZone) await client.query("SELECT set_config('TimeZone',$1,true)",[selection.timeZone]);
      const {rows:[key]} = await client.query<{id:string}>('SELECT gen_random_uuid() AS id');
      const id = key!.id;
      const credential = queueCredential(actor);
      await client.query(
        `INSERT INTO issue_ops_archive_jobs(id,project_id,actor_id,credential,moves,event) VALUES($1,$2,$3,$4,$5,$6)`,
        [id,projectId,actor.id,credential,JSON.stringify([{projectId}]),{
          type:'issue-ops.bulk.archived',payload:{jobId:id,projectId,actorId:actor.id},
        }],
      );
      const values = [...selection.values];
      const project = '$' + values.push(projectId);
      const job = '$' + values.push(id);
      const targets = await client.query(
        `WITH matches AS MATERIALIZED (${selection.sql})
         INSERT INTO issue_ops_archive_targets(job_id,issue_id)
         SELECT ${job},m.id FROM matches m
         WHERE m.project_id=${project}
           AND m.type_id IN (SELECT id FROM issue_types WHERE project_id=${project} AND NOT subtask)
         ORDER BY m.id
         ON CONFLICT DO NOTHING`, values,
      );
      const count = targets.rowCount ?? 0;
      if (selection.explicitCount !== undefined && !count) throw missing();
      const total = selection.explicitCount ?? count;
      const {rows:[record]} = await client.query<IssueOpsArchiveJob>(
        `UPDATE issue_ops_archive_jobs SET total=$2,processed=$3 WHERE id=$1 RETURNING ${jobColumns}`, [id,total,total-count],
      );
      wakeWorkOnCommit(client, 'issue_ops_archive_jobs');
      return record!;
    });
  }

  async status(actor: Actor, projectId: string, id: string) {
    const {rows:[record]} = await this.db.pool.query<IssueOpsArchiveJob>(
      `SELECT ${jobColumns} FROM issue_ops_archive_jobs WHERE project_id=$1 AND actor_id=$2 AND id=$3`, [projectId,actor.id,id],
    );
    if (!record) throw missing();
    return record;
  }

  async cancel(actor: Actor, projectId: string, id: string) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      // The worker holds the same row until its current batch and progress commit.
      const {rows:[stored]} = await client.query<IssueOpsArchiveJob & {event:DomainEvent}>(
        `SELECT ${jobColumns},event FROM issue_ops_archive_jobs WHERE project_id=$1 AND actor_id=$2 AND id=$3 FOR UPDATE`,
        [projectId,actor.id,id],
      );
      if (!stored) throw missing();
      const {event,...job} = stored;
      await this.access.lockPermissionChanges(client,'shared');
      await this.access.requireProject(actor,'issue-ops.archive',projectId,client);
      await requireLiveMutationToken(client,actor,projectId);
      if (job.state !== 'queued' && job.state !== 'running') return job;
      const {rows:[cancelled]} = await client.query<IssueOpsArchiveJob>(
        `UPDATE issue_ops_archive_jobs SET state='cancelled',error_code=NULL WHERE id=$1 RETURNING ${jobColumns}`, [id],
      );
      if (job.archived) tx.publish(event);
      wakeWorkOnCommit(client, 'issue_ops_archive_jobs');
      return cancelled!;
    });
  }
}

@Injectable()
export class IssueArchiveWorker extends IssueTransferWorker<ArchiveMove> {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) access: AccessService,
    @Inject(IssueLifecycle) lifecycle: IssueLifecycle,
  ) {
    super(db,{
      table:'issue_ops_archive_jobs',
      touches: ['issues','issue_history'],
      lock:'issue-ops.archive-jobs',
      errorCode:'ISSUE_OPS_ARCHIVE_BATCH_FAILED',
      moveBatch: async (tx,job,{projectId},size) => {
        const {client} = tx;
        await lockIssueConfiguration(client);
        await access.lockPermissionChanges(client,'shared');
        const {rows:[stored]} = await client.query<{credential:QueuedCredential}>(
          'SELECT credential FROM issue_ops_archive_jobs WHERE id=$1',[job.id],
        );
        const actor = stored && await currentQueuedActor(client,job.actor_id,projectId,stored.credential);
        if (!actor) throw new Error('Archive credential is no longer valid');
        await access.requireProject(actor,'issue-ops.archive',projectId,client);
        await requireLiveMutationToken(client,actor,projectId);
        const {rows} = await client.query<{issue_id:string}>(
          `SELECT issue_id FROM issue_ops_archive_targets WHERE job_id=$1 ${job.cursor ? 'AND issue_id>$3' : ''}
           ORDER BY issue_id LIMIT $2`, job.cursor ? [job.id,size,job.cursor] : [job.id,size],
        );
        const ids = rows.map(({issue_id}) => issue_id);
        if (!ids.length) return ids;

        const archived = await lifecycle.archiveBatch(tx,actor,projectId,ids,job.id);
        await client.query('UPDATE issue_ops_archive_jobs SET archived=archived+$2 WHERE id=$1',[job.id,archived]);
        return ids;
      },
      finish: async ({client},job) => {
        await client.query('DELETE FROM issue_ops_archive_targets WHERE job_id=$1',[job.id]);
      },
    });
  }

  protected async transferBatch() {
    if (await super.transferBatch()) return true;
    const cleanup = await this.db.pool.query(`
      WITH cancelled AS (
        SELECT j.id FROM issue_ops_archive_jobs j WHERE state='cancelled'
          AND EXISTS (SELECT 1 FROM issue_ops_archive_targets t WHERE t.job_id=j.id)
        ORDER BY j.created_at,j.id LIMIT 1
      ), chunk AS MATERIALIZED (
        SELECT t.job_id,t.issue_id FROM issue_ops_archive_targets t JOIN cancelled c ON c.id=t.job_id
        ORDER BY t.issue_id LIMIT 500 FOR UPDATE OF t SKIP LOCKED
      )
      DELETE FROM issue_ops_archive_targets t USING chunk c WHERE t.job_id=c.job_id AND t.issue_id=c.issue_id
    `);
    return !!cleanup.rowCount;
  }
}
