import {Inject, Injectable, type OnModuleDestroy, type OnModuleInit} from '@nestjs/common';
import {AccessService, Database, EventBus} from '../../core';
import {IssueTransferWorker, transferBudgetExceeded} from '../../core/issue-transfer';
import {withPermissionSnapshot} from '../../core/permission-snapshot';
import {WorkflowApprovals} from './approvals';
import {reconcileApprovalBatch} from './approval-reconciliation-batch';

type Reconciliation = {projectId: string};
const approverGroups = 'ARRAY(SELECT group_id FROM permission_effective_groups($1::uuid))';
const groupAndAncestors = `ARRAY(
  SELECT $2::uuid UNION ALL SELECT parent_id FROM directory_sync_group_closure WHERE child_id=$2
)`;

@Injectable()
export class ApprovalReconciliation extends IssueTransferWorker<Reconciliation> implements OnModuleInit, OnModuleDestroy {
  private stop?: () => void;

  constructor(@Inject(Database) private readonly db: Database, @Inject(EventBus) private readonly bus: EventBus,
    @Inject(AccessService) access: AccessService, @Inject(WorkflowApprovals) approvals: WorkflowApprovals) {
    super(db, {
      touches: ['issues','workflow_approval_people','workflow_approval_rounds','workflow_approval_search','issue_history'],
      table: 'workflow_approval_reconciliations',
      lock: 'workflow.approval.reconciliation',
      errorCode: 'APPROVAL_RECONCILIATION_FAILED',
      retryForever: true,
      publishOnCompletion: false,
      fairness: {owners: 'workflow_approval_owners', dispatchSequence: 'workflow_approval_dispatch', ownerColumn: 'id'},
      batchSize: 16,
      async failed(client,job,{sqlState}) {
        if (transferBudgetExceeded(sqlState)) await client.query(
          'UPDATE workflow_approval_reconciliations SET round_budget=greatest(1,round_budget/2) WHERE id=$1',[job.id]);
      },
      finish: async (tx, job) => {
        const again = await tx.client.query(`UPDATE workflow_approval_reconciliations
          SET step=0,cursor=NULL,rescan=false,state='queued' WHERE id=$1 AND rescan`, [job.id]);
        if (again.rowCount) return 'requeue';
        tx.publish({type: 'workflow.approval.reconciled', payload: {projectId: job.moves[0]!.projectId}});
      },
      moveBatch: (outer, job, {projectId}, size) => withPermissionSnapshot(db, outer, tx =>
        reconcileApprovalBatch(tx, access, approvals, projectId, job.cursor, size)),
    });
  }

  onModuleInit() {
    this.stop = this.bus.subscribe(async event => {
      switch (event.type) {
        case 'permissions.changed':
          await this.scheduleFor('p.id=$1', [event.payload.projectId]);
          break;
        case 'identity.account.changed':
          if (event.payload.operation === 'profile-updated') break;
          // A returning group member is no longer in any stored roster; find the rounds by group.
          await this.scheduleBySource(event.payload.userId, approverGroups);
          break;
        case 'directory-sync.user.changed':
          await this.scheduleBySource(event.payload.userId, approverGroups);
          if (event.payload.operation === 'deleted') await this.scheduleGroupRounds();
          break;
        case 'permission-directory.membership.changed':
          await this.scheduleBySource(event.payload.userId, groupAndAncestors, [event.payload.groupId]);
          break;
        case 'directory-sync.nesting.changed':
          await this.scheduleBySource(null, groupAndAncestors, [event.payload.parentId]);
          break;
        case 'directory-sync.group.changed':
          // A deleted group no longer has a path to its former ancestors.
          if (event.payload.operation === 'deleted') await this.scheduleGroupRounds();
          else await this.scheduleBySource(null, groupAndAncestors, [event.payload.groupId]);
          break;
        case 'directory-sync.completed':
          await this.scheduleGroupRounds();
          break;
        case 'permission-directory.changed':
          if (event.payload.kind === 'group' && event.payload.operation !== 'created')
            await this.scheduleGroupRounds();
          break;
        case 'identity.directory-policy.changed':
          await this.scheduleFor('true', []);
      }
    }, {name: 'workflow.approval.reconciliation', mode: 'durable'});
  }

  async onModuleDestroy() {
    this.stop?.();
    await super.onModuleDestroy();
  }

  private scheduleGroupRounds() {
    return this.scheduleFor(`EXISTS (SELECT 1 FROM workflow_approval_rounds r
      WHERE r.project_id=p.id AND r.state='pending' AND cardinality(r.source_group_ids)>0)`, []);
  }

  private scheduleBySource(userId: string | null, groups: string, values: string[] = []) {
    // A common approver or group can match the entire pending history. Test an
    // indexed prefix first so we do not build a global set of duplicate project
    // IDs before finding that project's first match. For a sparse match the
    // exact fallback uses array parameters resolved at execution so costing
    // that branch does not assume it also has to find the prefix's common hit.
    return this.scheduleFor(`CASE WHEN NOT coalesce((
        SELECT true FROM workflow_approval_rounds WHERE project_id=p.id AND state='pending' ORDER BY issue_id LIMIT 1
      ),false) THEN false
      WHEN EXISTS (
        SELECT 1 FROM (
          SELECT issue_id FROM workflow_approval_rounds
          WHERE project_id=p.id AND state='pending'
          ORDER BY issue_id LIMIT 64
        ) sample
        CROSS JOIN LATERAL (
          SELECT source_group_ids FROM workflow_approval_rounds
          WHERE issue_id=sample.issue_id AND state='pending' LIMIT 1
        ) round
        LEFT JOIN LATERAL (
          SELECT approver_ids FROM workflow_approval_search
          WHERE project_id=p.id AND issue_id=sample.issue_id AND state='pending' LIMIT 1
        ) roster ON true
        WHERE round.source_group_ids && ${groups} OR roster.approver_ids @> ARRAY[$1::uuid]
      ) THEN true
      WHEN p.id IN (
        SELECT project_id FROM workflow_approval_rounds
        WHERE state='pending' AND source_group_ids && (SELECT ${groups})
      ) THEN true
      ELSE p.id IN (
        SELECT project_id FROM workflow_approval_search
        WHERE state='pending' AND approver_ids @> (SELECT ARRAY[$1::uuid])
      ) END`, [userId,...values]);
  }

  private async scheduleFor(scope: string, values: (string | null)[]) {
    const {rowCount} = await this.db.pool.query(`INSERT INTO workflow_approval_reconciliations AS job(id,moves)
      SELECT p.id,jsonb_build_array(jsonb_build_object('projectId',p.id))
      FROM projects p WHERE NOT p.archived AND (${scope})
      AND coalesce((SELECT true FROM workflow_approval_rounds
        WHERE project_id=p.id AND state='pending' ORDER BY issue_id LIMIT 1),false)
      ORDER BY p.id
      ON CONFLICT (id) DO UPDATE SET actor_id=NULL,
        rescan=job.state IN ('running','failed','queued') AND (job.rescan OR job.cursor IS NOT NULL OR job.step>0),
        state=CASE WHEN job.state='running' THEN job.state ELSE 'queued' END,
        step=CASE WHEN job.state='completed' THEN 0 ELSE job.step END,
        processed=CASE WHEN job.state='completed' THEN 0 ELSE job.processed END,
        attempts=CASE WHEN job.state IN ('completed','failed') THEN 0 ELSE job.attempts END,
        round_budget=CASE WHEN job.state='completed' THEN 16 ELSE job.round_budget END,
        error_code=CASE WHEN job.state IN ('completed','failed') THEN NULL ELSE job.error_code END,
        ready_at=CASE WHEN job.state IN ('completed','failed') THEN clock_timestamp() ELSE job.ready_at END`, values);
    if (rowCount) this.wake();
  }
}
