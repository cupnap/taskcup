import {Inject, Injectable, Logger} from '@nestjs/common';
import {projectTrashDays} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService, Database} from '../../core';
import {attemptIssueTransfer} from '../../core/issue-transfer';
import {Retention} from '../../core/retention';
import {purgeIssueRows} from './trash-retention';

const batchSize = 1000;
const purgeDue = `(trash_purge_requested_at IS NOT NULL OR trashed_at<=statement_timestamp()-$1*interval '1 day')
  AND (trash_purge_retry_at IS NULL OR trash_purge_retry_at<=statement_timestamp())`;

@Injectable()
export class ProjectTrashCleanup extends Retention {
  protected override readonly idleDelayMs = 10_000;
  constructor(@Inject(Database) private readonly db:Database, @Inject(AccessService) private readonly access:AccessService) {super();}

  async purge() {
    let claimed: string | undefined;
    try {
      return await this.db.transaction(async tx => {
        claimed = undefined;
        const {client} = tx;
        // Guest assignments and expiry cannot change between claiming the
        // project and removing the last batch of issues.
        await this.access.lockPermissionChanges(client,'shared');
        const {rows:[project]} = await client.query<{id:string;failed_at:Date|null}>(`SELECT id,trash_purge_failed_at AS failed_at FROM projects
          WHERE ${purgeDue}
          ORDER BY trash_purge_requested_at NULLS LAST,trashed_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`,[projectTrashDays]);
        if (!project) return 0;
        const {id} = project;
        claimed = id;
        // A failed batch rolls back alone and the project is retried later.
        const attempt = await attemptIssueTransfer(this.db, tx, async batch => {
          const {rows} = await batch.client.query<{id:string}>(`SELECT id FROM issues WHERE project_id=$1
            ORDER BY number LIMIT $2 FOR UPDATE`,[id,batchSize]);
          await purgeIssueRows(batch,rows.map(issue=>issue.id),'project');
          if (rows.length<batchSize) {
            await batch.client.query('SELECT purge_project_automation($1)',[id]);
            await batch.client.query('DELETE FROM projects WHERE id=$1',[id]);
            batch.publish({type:'project.purged',payload:{projectId:id}});
          } else if (project.failed_at) {
            await batch.client.query('UPDATE projects SET trash_purge_failed_at=NULL,trash_purge_retry_at=NULL WHERE id=$1',[id]);
          }
        }, {lockMs: 2000, statementMs: 8000});
        if (attempt.ok) attempt.events.forEach(event => tx.publish(event));
        else await this.defer(client,id);
        // Retention immediately tries the next eligible batch, also after a
        // failure. Deferred projects are skipped until their retry time.
        return batchSize;
      });
    } catch (error) {
      if (!claimed) throw error;
      // A transaction deadline can abort the entire connection, including the
      // savepoint. Record the retry separately if the project is still due.
      await this.db.transaction(async ({client}) => {
        const {rows:[project]} = await client.query<{id:string}>(`SELECT id FROM projects
          WHERE id=$2 AND ${purgeDue} FOR UPDATE SKIP LOCKED`,[projectTrashDays,claimed]);
        if (project) await this.defer(client,project.id);
      });
      return batchSize;
    }
  }

  private async defer(client: PoolClient, projectId: string) {
    await client.query(`UPDATE projects SET trash_purge_failed_at=statement_timestamp(),
      trash_purge_retry_at=statement_timestamp()+interval '1 minute' WHERE id=$1`,[projectId]);
    Logger.warn('Project purge batch deferred',ProjectTrashCleanup.name);
  }
}
