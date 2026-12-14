import {Inject, Injectable} from '@nestjs/common';
import {AccessService, Database} from '../../core';
import {IssueTransferWorker} from '../../core/issue-transfer';
import {withPermissionSnapshot} from '../../core/permission-snapshot';
import {continueApprovalRoster, type PublishedApprovals} from './approval-publication-roster';
import {refreshApprovalRoster} from './approval-roster-refresh';
import {WorkflowApprovals} from './approvals';

type RosterFill = {projectId: string; refresh?: true};

@Injectable()
export class ApprovalRosterFillWorker extends IssueTransferWorker<RosterFill> {
  constructor(@Inject(Database) db: Database, @Inject(AccessService) access: AccessService,
    @Inject(WorkflowApprovals) approvals: WorkflowApprovals) {
    super(db,{
      table:'workflow_approval_roster_fills',
      touches:['workflow_approval_people','workflow_approval_search','mail_delivery'],
      lock:'workflow.approval.roster.fill',
      errorCode:'APPROVAL_ROSTER_FILL_FAILED',
      batchSize:1_000,
      retryForever:true,
      publishOnCompletion:false,
      fairness:{owners:'workflow_approval_publication_owners',dispatchSequence:'workflow_approval_dispatch',ownerColumn:'project_id'},
      moveBatch:(outer,job,{projectId,refresh},limit) => withPermissionSnapshot(db,outer,async tx => {
        const {rows:[state]} = await tx.client.query<PublishedApprovals>(`
          SELECT live,version,approval_revisions AS revisions FROM workflow_schemes WHERE project_id=$1 FOR SHARE`, [projectId]);
        if (!state) return [];
        if (refresh) {
          await refreshApprovalRoster(tx,access,approvals,state,projectId,job.id,job.actor_id);
          return [];
        }
        if (!job.cursor) return [];
        const next = await continueApprovalRoster(tx,access,projectId,state,{round:job.id,after:job.cursor},limit);
        return {ids:[],processed:0,hasMore:!!next,cursor:next?.after};
      }),
      async finish(tx,job) {
        const projectId = job.moves[0]!.projectId;
        const {client} = tx;
        await client.query(`SELECT FROM workflow_approval_rounds r JOIN issues i ON i.id=r.issue_id
          WHERE r.id=$1 FOR NO KEY UPDATE OF i NOWAIT`,[job.id]);
        const {rows:[round]} = await client.query<{dirty:boolean;initial:boolean}>(`
          SELECT roster_refresh_pending AND state='pending' AS dirty,initial_roster_xid IS NOT NULL AS initial
          FROM workflow_approval_rounds WHERE id=$1`,[job.id]);
        if (round?.dirty) {
          await client.query(`UPDATE workflow_approval_roster_fills SET step=0,cursor=NULL,state='queued',
            moves=jsonb_build_array(jsonb_build_object('projectId',$2::uuid,'refresh',true)) WHERE id=$1`,[job.id,projectId]);
          return 'requeue';
        }
        let readyRoundId: string | undefined;
        if (round?.initial) {
          await client.query(`UPDATE workflow_approval_rounds SET roster_building=false
            WHERE id=$1 AND roster_building`,[job.id]);
          if ((await client.query('SELECT FROM workflow_deferred_approval_requests WHERE round_id=$1',[job.id])).rowCount)
            readyRoundId = job.id;
        }
        await tx.client.query('DELETE FROM workflow_approval_roster_fills WHERE id=$1',[job.id]);
        tx.publish({type:'workflow.approval.reconciled',payload:{projectId,readyRoundId}});
      },
    });
  }
}
