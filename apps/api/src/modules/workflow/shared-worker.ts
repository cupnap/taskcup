import {Inject, Injectable} from '@nestjs/common';
import type {WorkflowScheme} from '@taskcup/shared';
import {AccessService, Database} from '../../core';
import {IssueTransferWorker, transferBudgetExceeded} from '../../core/issue-transfer';
import {withPermissionSnapshot} from '../../core/permission-snapshot';
import {migrateIssueStatuses} from '../issues';
import {rebuildApprovalRounds} from './approval-batch';
import {planMigratedApprovals} from './approval-publication';
import {continueApprovalRoster, reduceRosterBudget, saveRosterProgress, type PublishedApprovals} from './approval-publication-roster';
import {WorkflowPublication} from './publication';
import type {WorkflowTransfer} from './shared-projection';

@Injectable()
export class SharedWorkflowWorker extends IssueTransferWorker<WorkflowTransfer> {
  constructor(@Inject(Database) db: Database, @Inject(WorkflowPublication) publication: WorkflowPublication,
    @Inject(AccessService) access: AccessService) {
    super(db, {
      table: 'shared_workflow_migrations',
      touches: ['issues','issue_history','workflow_approval_rounds','workflow_approval_people','workflow_approval_search','mail_delivery'],
      lock: 'workflow.shared.migrations',
      errorCode: 'WORKFLOW_BATCH_FAILED',
      moveBatch: (outer, job, move, size) => withPermissionSnapshot(db, outer, async tx => {
        const {client} = tx;
        const {projectId, placements} = move;
        // Each step keeps one project as the unit of work. The input pairs are
        // unique, so each indexed range can contribute at most one page.
        if (!placements.length) return [];
        const {rows: [state]} = await client.query<PublishedApprovals>(`
          SELECT live,version,approval_revisions AS revisions FROM workflow_schemes WHERE project_id=$1 FOR SHARE`, [projectId]);
        if (!state) return [];
        const {rows: [progress]} = await client.query<{budget: number; round: string | null; after: string | null}>(`
          SELECT roster_budget AS budget,roster_round AS round,roster_after AS after
          FROM shared_workflow_migrations WHERE id=$1`, [job.id]);
        const budget = progress!.budget;
        const started = performance.now();
        if (progress!.round && progress!.after) {
          const next = await continueApprovalRoster(tx,access,projectId,state,
            {round:progress!.round,after:progress!.after},budget);
          await saveRosterProgress(client,'shared_workflow_migrations',job.id,next,performance.now()-started);
          return {ids:[],processed:0,hasMore:true,cursor:job.cursor};
        }
        const {rows} = await client.query<{id: string; typeId: string; statusId: string; inactive: boolean; changed: boolean}>(
          `WITH selected AS MATERIALIZED (
             SELECT candidate.id,p."toId" FROM jsonb_to_recordset($2::jsonb) AS p("typeId" uuid,"fromId" uuid,"toId" uuid)
             CROSS JOIN LATERAL (
               SELECT i.id FROM issues i
               WHERE i.project_id=$1 AND i.type_id=p."typeId" AND i.status_id=p."fromId"
                 ${job.cursor ? 'AND i.id>$4' : ''}
               ORDER BY i.id LIMIT $3
             ) candidate ORDER BY candidate.id LIMIT $3
           )
           SELECT i.id,i.type_id AS "typeId",s."toId" AS "statusId",i.status_id<>s."toId" AS changed,
             (i.archived_at IS NOT NULL OR i.deleted_at IS NOT NULL) AS inactive
           FROM selected s JOIN issues i USING(id) ORDER BY i.id FOR UPDATE OF i`,
          [projectId, JSON.stringify(placements), size, ...(job.cursor ? [job.cursor] : [])],
        );
        if (!rows.length) return [];
        if (!state.live.workflows.some(flow => flow.approvals?.length)) {
          const ids = rows.map(row => row.id);
          await migrateIssueStatuses(tx,projectId,job.actor_id,placements,ids);
          return ids;
        }
        const plan = await planMigratedApprovals(client,access,projectId,state.live,rows,budget);
        const ids = rows.slice(0,plan.processed).map(row => row.id);
        const moved = await migrateIssueStatuses(tx,projectId,job.actor_id,placements,ids,true);
        const movedIds = new Set(moved.map(({id}) => id));
        const created = await rebuildApprovalRounds(tx,access,projectId,job.actor_id,state.version,
          plan.replacements.filter(({issue}) => movedIds.has(issue.id)));
        const round = plan.partial && created.get(plan.partial.issueId);
        const next = round ? {round,after:plan.partial!.after} : null;
        await saveRosterProgress(client,'shared_workflow_migrations',job.id,next,performance.now()-started);
        return {ids,processed:ids.length,hasMore:!!round || ids.length < rows.length || rows.length === size};
      }),
      async failed(client, job, {sqlState}) {
        if (transferBudgetExceeded(sqlState)) await reduceRosterBudget(client,'shared_workflow_migrations',job.id);
      },
      finish: async (tx, job) => {
        const {client} = tx;
        const approvalWork = await client.query(`SELECT 1 FROM workflow_approval_publications
          WHERE id=ANY($1::uuid[]) AND state IN ('queued','running') LIMIT 1`, [job.moves.map(move => move.projectId)]);
        if (approvalWork.rowCount) {
          await client.query(`UPDATE shared_workflow_migrations
            SET ready_at=clock_timestamp()+interval '250ms' WHERE id=$1`, [job.id]);
          return 'requeue';
        }
        for (const {projectId} of job.moves) {
          const {rows: [scheme]} = await client.query<{live: WorkflowScheme}>(
            'SELECT live FROM workflow_schemes WHERE project_id=$1 AND shared_migration_id=$2 FOR UPDATE',
            [projectId, job.id],
          );
          if (!scheme) continue;
          await publication.retireStatuses(client, projectId, scheme.live.statuses.map(status => status.id));
          await client.query('UPDATE workflow_schemes SET shared_migration_id=NULL WHERE project_id=$1', [projectId]);
        }
        await client.query('UPDATE shared_workflow_schemes SET migration_id=NULL WHERE migration_id=$1', [job.id]);
      },
    });
  }
}
