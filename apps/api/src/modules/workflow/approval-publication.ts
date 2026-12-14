import {Inject, Injectable} from '@nestjs/common';
import {isDeepStrictEqual} from 'node:util';
import type {WorkflowApprovalStep, WorkflowScheme} from '@taskcup/shared';
import {AccessService, Database, wakeWorkOnCommit, type Transaction} from '../../core';
import {lockIssueConfiguration,lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {IssueTransferWorker, transferBudgetExceeded} from '../../core/issue-transfer';
import {withPermissionSnapshot} from '../../core/permission-snapshot';
import {rebuildApprovalRounds, type ApprovalReplacement} from './approval-batch';
import {approvalRevisionKey as revisionKey, continueApprovalRoster, planRosterPortion, reduceRosterBudget, saveRosterProgress,
  type PublishedApprovals as Live, type RosterCursor} from './approval-publication-roster';
import {selectWorkflow} from './policy';

type StatusEntry = {id: string; statusId: string};
type PublicationMove = {projectId: string};
type ApprovalPlacement = StatusEntry & {
  typeId: string; inactive: boolean; roundId: string | null; roundStatus: string | null;
  workflowId: string | null; configurationVersion: number | null; placedStatus: string | null;
};

function comparableStep(step: WorkflowApprovalStep) {
  return {...step,
    approverIds: [...step.approverIds].sort(),
    exclude: [...(step.exclude ?? [])].sort(),
    source: step.source?.kind === 'groups' ? {...step.source, groupIds: [...step.source.groupIds].sort()} : step.source,
  };
}

function configurations(scheme: WorkflowScheme, typeId: string) {
  const flow = selectWorkflow(scheme,typeId);
  return new Map((flow.approvals ?? []).map(step => [step.statusId,{flowId:flow.id,step:comparableStep(step)}]));
}

export async function schedulePublishedApprovals(tx: Transaction, actorId: string, projectId: string,
  before: WorkflowScheme, next: WorkflowScheme, version: number, moved: StatusEntry[] = [], local = false) {
  const {client} = tx;
  const revisions: Record<string, number> = {};
  if (before.workflows.some(flow => flow.approvals?.length) || next.workflows.some(flow => flow.approvals?.length)) {
    const {rows: types} = await client.query<{id: string}>('SELECT id FROM issue_types WHERE project_id=$1', [projectId]);
    for (const {id} of types) {
      const previous = configurations(before,id);
      const current = configurations(next,id);
      for (const status of new Set([...previous.keys(), ...current.keys()]))
        if (!isDeepStrictEqual(previous.get(status),current.get(status))) revisions[revisionKey(id,status)] = version;
    }
  }
  const changed = Object.keys(revisions).length > 0;
  if (changed) await client.query(`
    UPDATE workflow_schemes SET approval_revisions=approval_revisions || $2::jsonb WHERE project_id=$1`,
  [projectId, JSON.stringify(revisions)]);
  const pending = changed && (await client.query(
    "SELECT 1 FROM workflow_approval_rounds WHERE project_id=$1 AND state='pending' LIMIT 1", [projectId],
  )).rowCount;
  const restart = Boolean(moved.length || pending);
  const versions = local ? [version] : [];
  if (restart) {
    await client.query(`INSERT INTO workflow_approval_publications(id,actor_id,moves,versions)
      VALUES($1,$2,jsonb_build_array(jsonb_build_object('projectId',$1::uuid)),$3)
      ON CONFLICT(id) DO UPDATE SET state='queued',step=0,cursor=NULL,processed=0,attempts=0,error_code=NULL,
        ready_at=clock_timestamp(), actor_id=excluded.actor_id, versions=workflow_approval_publications.versions || excluded.versions,
        roster_budget=DEFAULT,roster_ceiling=DEFAULT`,
    [projectId, actorId, versions]);
    if (moved.length) await client.query(`
      INSERT INTO workflow_approval_publication_placements(project_id,issue_id,status_id)
      SELECT $1,id,"statusId" FROM jsonb_to_recordset($2::jsonb) i(id uuid,"statusId" uuid)
      ON CONFLICT (project_id,issue_id) DO UPDATE SET status_id=excluded.status_id`, [projectId, JSON.stringify(moved)]);
    wakeWorkOnCommit(client, 'workflow_approval_publications');
    return;
  }
  if (!local) return;
  const deferred = await client.query(`UPDATE workflow_approval_publications SET versions=versions || $2::integer[],
    state=CASE WHEN state='failed' THEN 'queued' ELSE state END,
    attempts=CASE WHEN state='failed' THEN 0 ELSE attempts END WHERE id=$1 AND state<>'completed'`, [projectId, versions]);
  if (deferred.rowCount) wakeWorkOnCommit(client, 'workflow_approval_publications');
  else tx.publish({type: 'workflow.published', payload: {projectId, version}});
}

@Injectable()
export class ApprovalPublicationWorker extends IssueTransferWorker<PublicationMove> {
  constructor(@Inject(Database) db: Database, @Inject(AccessService) access: AccessService) {
    super(db, {
      touches: ['workflow_approval_people','workflow_approval_rounds','workflow_approval_search','issue_history','mail_delivery'],
      table: 'workflow_approval_publications',
      lock: 'workflow.approval.publication',
      errorCode: 'APPROVAL_PUBLICATION_FAILED',
      retryForever: true,
      publishOnCompletion: false,
      batchSize: 160,
      fairness: {owners:'workflow_approval_publication_owners',dispatchSequence:'workflow_approval_dispatch',ownerColumn:'id'},
      async moveBatch(outer, job, {projectId}, limit) {
        await lockIssueConfiguration(outer.client);
        await lockProjectIssueConfiguration(outer.client,projectId);
        return withPermissionSnapshot(db, outer, async tx => {
          // A publication may be waiting to update this job. An MVCC read lets
          // this batch finish, then the new publication can restart its scan.
          const {rows: [state]} = await tx.client.query<Live>(`
            SELECT live,version,approval_revisions AS revisions FROM workflow_schemes WHERE project_id=$1`, [projectId]);
          if (!state) return [];
          const {rows: [progress]} = await tx.client.query<{budget: number; round: string | null; after: string | null}>(`
            SELECT roster_budget AS budget,roster_round AS round,roster_after AS after
            FROM workflow_approval_publications WHERE id=$1`, [job.id]);
          const started = performance.now();
          const {batch, roster} = progress!.round && progress!.after
            ? {batch: {ids: [], processed: 0, hasMore: true, cursor: job.cursor},
              roster: await continueApprovalRoster(tx, access, projectId, state, {round: progress!.round, after: progress!.after},
                progress!.budget)}
            : await reconcileBatch(tx, access, job.actor_id, projectId, state, job.cursor, limit, progress!.budget);
          await saveRosterProgress(tx.client,'workflow_approval_publications',job.id,roster,performance.now()-started);
          return batch;
        });
      },
      // Statement and whole-transaction deadlines both reduce the next portion.
      async failed(client, job, {sqlState}) {
        if (transferBudgetExceeded(sqlState)) await reduceRosterBudget(client,'workflow_approval_publications',job.id);
      },
      async finish(tx, job) {
        const {rows: [row]} = await tx.client.query<{versions: number[]}>(
          'SELECT versions FROM workflow_approval_publications WHERE id=$1', [job.id],
        );
        for (const version of row!.versions) tx.publish({type:'workflow.published',payload:{projectId:job.id,version}});
        await tx.client.query("UPDATE workflow_approval_publications SET versions='{}' WHERE id=$1", [job.id]);
      },
    });
  }
}

async function reconcileBatch(tx: Transaction, access: AccessService, actorId: string, projectId: string,
  state: Live, cursor: string | null, limit: number, budget: number) {
  const {client} = tx;
  const range = cursor ? 'AND issue_id>$3' : '';
  const {rows} = await client.query<Pick<ApprovalPlacement,'id'|'statusId'|'typeId'|'inactive'|'placedStatus'>>(`
    WITH selected AS MATERIALIZED (
      SELECT issue_id FROM (
        (SELECT issue_id FROM workflow_approval_rounds
         WHERE project_id=$1 AND state='pending' ${range} ORDER BY issue_id LIMIT $2)
        UNION
        (SELECT issue_id FROM workflow_approval_publication_placements
         WHERE project_id=$1 ${range} ORDER BY issue_id LIMIT $2)
      ) candidates ORDER BY issue_id LIMIT $2
    )
    SELECT c.issue_id AS id,i.status_id AS "statusId",i.type_id AS "typeId",
      (i.id IS NULL OR i.archived_at IS NOT NULL OR i.deleted_at IS NOT NULL) AS inactive,
      p.status_id AS "placedStatus"
    FROM selected c
    LEFT JOIN LATERAL (SELECT id,status_id,type_id,archived_at,deleted_at FROM issues
      WHERE id=c.issue_id AND project_id=$1 FOR NO KEY UPDATE) i ON true
    LEFT JOIN workflow_approval_publication_placements p ON p.project_id=$1 AND p.issue_id=c.issue_id
    ORDER BY c.issue_id`, [projectId, limit, ...(cursor ? [cursor] : [])]);
  if (!rows.length) return {batch: [], roster: null};
  // Read approvals in a fresh snapshot after taking the issue locks. A vote
  // that just completed must be visible to the publisher even after waiting.
  type ActiveRound = Pick<ApprovalPlacement,'roundId'|'roundStatus'|'workflowId'|'configurationVersion'> & {issueId: string};
  const {rows: pending} = await client.query<ActiveRound>(`
    SELECT r.id AS "roundId",r.issue_id AS "issueId",r.status_id AS "roundStatus",
      r.workflow_id AS "workflowId",r.configuration_version AS "configurationVersion"
    FROM unnest($2::uuid[]) target(id) CROSS JOIN LATERAL (
      SELECT id,issue_id,status_id,workflow_id,configuration_version FROM workflow_approval_rounds
      WHERE issue_id=target.id AND project_id=$1 AND state='pending' OFFSET 0
    ) r`, [projectId,rows.map(({id}) => id)]);
  const rounds = new Map(pending.map(round => [round.issueId,round]));
  const affected = new Map(rows.flatMap((row): [string, ApprovalReplacement][] => {
    if (!row.typeId) return [];
    const round = rounds.get(row.id);
    const flow = selectWorkflow(state.live,row.typeId);
    const step = row.inactive ? undefined : flow.approvals?.find(candidate => candidate.statusId===row.statusId);
    const existing = round && step && round.roundStatus===row.statusId && round.workflowId===flow.id &&
      round.configurationVersion! >= (state.revisions[revisionKey(row.typeId,row.statusId)] ?? 0);
    if (existing || (!round && (!step || row.placedStatus!==row.statusId))) return [];
    return [[row.id,{issue:{id:row.id,statusId:row.statusId,projectId},workflowId:flow.id,roundId:round?.roundId ?? undefined,step}]];
  }));
  const plan = await planRosterPortion(client,access, rows.map(({id}) => id), affected, budget);
  const created = await rebuildApprovalRounds(tx,access,projectId,actorId,state.version,plan.replacements);
  const done = rows.slice(0, plan.processed);
  const placements = done.flatMap(row => row.placedStatus ? [row.id] : []);
  if (placements.length) await client.query(
    'DELETE FROM workflow_approval_publication_placements WHERE project_id=$1 AND issue_id=ANY($2::uuid[])', [projectId, placements],
  );
  const round = plan.partial && created.get(plan.partial.issueId);
  const roster: RosterCursor | null = round ? {round, after: plan.partial!.after} : null;
  const ids = done.map(({id}) => id);
  return {batch: {ids, processed: ids.length, hasMore: !!roster || done.length < rows.length || rows.length >= limit}, roster};
}

export async function planMigratedApprovals(client: Transaction['client'], access: AccessService, projectId: string, live: WorkflowScheme,
  selected: (Pick<ApprovalPlacement, 'id' | 'typeId' | 'statusId' | 'inactive'> & {changed: boolean})[], budget: number) {
  const moving = selected.filter(row => row.changed);
  const {rows: pending} = await client.query<{issueId: string; id: string}>(`
    SELECT target.id AS "issueId",r.id FROM unnest($2::uuid[]) target(id) CROSS JOIN LATERAL (
      SELECT id FROM workflow_approval_rounds
      WHERE issue_id=target.id AND project_id=$1 AND state='pending' LIMIT 1
    ) r`, [projectId,moving.map(({id}) => id)]);
  const rounds = new Map(pending.map(row => [row.issueId,row.id]));
  const affected = new Map(moving.flatMap(({id,typeId,statusId,inactive}): [string,ApprovalReplacement][] => {
    const flow = selectWorkflow(live,typeId);
    const step = inactive ? undefined : flow.approvals?.find(candidate => candidate.statusId===statusId);
    const roundId = rounds.get(id);
    return step || roundId ? [[id,{issue:{id,statusId,projectId}, workflowId:flow.id,roundId,step}]] : [];
  }));
  return planRosterPortion(client,access,selected.map(({id}) => id),affected,budget);
}
