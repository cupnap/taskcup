import {Inject, Injectable} from '@nestjs/common';
import type {Actor, IssueType, NewIssue, Plan, PlanDraftCreate} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {ApiError, statusOf, type Transaction} from '../../core';
import {selectablePerson} from '../../core/selectable-people';
import {requireLiveMutationToken} from '../../core/token-admission';
import {BoardConfig, BoardSprints} from '../boards';
import {IssueHierarchy, IssueReader, Issues, IssueTransitionPolicy, parseIssueCreation} from '../issues';
import {Plans, planNotFound} from './service';
import {draftIssueScope, visibleDraftCreations} from './draft-preview';
import {PlanWorkItems} from './work-items';
import {rebind} from './work-sql';

export type DraftCreation = {
  id:string; projectId:string; issue:PlanDraftCreate['issue']; sprintId:string|null;
};

@Injectable()
export class PlanDraftCreations {
  constructor(
    @Inject(Plans) private readonly plans:Plans,
    @Inject(PlanWorkItems) private readonly items:PlanWorkItems,
    @Inject(BoardConfig) private readonly boards:BoardConfig,
    @Inject(BoardSprints) private readonly sprints:BoardSprints,
    @Inject(Issues) private readonly issues:Issues,
    @Inject(IssueReader) private readonly reader:IssueReader,
    @Inject(IssueHierarchy) private readonly hierarchy:IssueHierarchy,
    @Inject(IssueTransitionPolicy) private readonly workflow:IssueTransitionPolicy,
  ) {}

  async visible(client:PoolClient, actor:Actor, plan:Plan, scenarioId:string, ids:readonly string[]) {
    if (!ids.length) return new Map<string,DraftCreation>();
    const values:unknown[] = [scenarioId,ids];
    const {rowCount} = await client.query(
      'SELECT 1 FROM plan_draft_creates WHERE scenario_id=$1 AND id=ANY($2::uuid[]) LIMIT 1',values,
    );
    if (!rowCount) return new Map<string,DraftCreation>();
    const projects = await this.items.sourceProjects(client,actor,plan);
    const visible = visibleDraftCreations(this.plans.access,actor,projects,value => '$' + values.push(value));
    const {rows} = await client.query<DraftCreation>(`
      SELECT id,project_id AS "projectId",issue,sprint_id AS "sprintId"
      FROM (${visible}) c WHERE scenario_id=$1 AND id=ANY($2::uuid[]) ORDER BY id`,values);
    return new Map(rows.map(row => [row.id,row]));
  }

  async requireProject(client:PoolClient, actor:Actor, plan:Plan, projectId:string) {
    if (!(await this.items.sourceProjects(client,actor,plan)).has(projectId)) throw planNotFound();
    await this.plans.access.requireProject(actor,'issue.create',projectId,client,undefined,'write');
    await requireLiveMutationToken(client,actor,projectId);
  }

  async allowedSprints(client:PoolClient, actor:Actor, plan:Plan, projectId:string, sprintId?:string) {
    const allowed = await this.plans.access.can(actor,'board.rank',{projectId},client,'write');
    if (!allowed) return [];
    const view = this.plans.access.accessibleProjects(actor,'board.view','read');
    const values:unknown[] = [projectId];
    const bind = (value:unknown) => '$' + values.push(value);
    const grants = rebind(view,bind);
    const byId = sprintId ? ' AND s.id=' + bind(sprintId) : '';
    const boardIds = plan.sources.filter(source => source.kind === 'board').map(source => source.id);
    const {rows} = await client.query<{id:string;name:string;boardId:string;projectId:string}>(`
      SELECT s.id,s.name,s.board_id AS "boardId",s.project_id AS "projectId"
      FROM board_sprints s JOIN boards b ON b.id=s.board_id AND b.kind='scrum'
      WHERE s.deleted_at IS NULL AND s.status<>'completed' ${byId}
        AND (s.project_id=$1 OR s.board_id=ANY(${bind(boardIds)}::uuid[]))
        AND s.project_id IN (SELECT id FROM (${grants}) readable)
      ORDER BY s.start_date NULLS LAST,s.id`,values);
    const readable = new Set<string>();
    const rejected = new Set<string>();
    for (const {boardId} of rows) {
      if (readable.has(boardId) || rejected.has(boardId)) continue;
      try {
        await this.boards.readable(actor,boardId,client);
        readable.add(boardId);
      } catch (error) {
        if (statusOf(error) !== 404) throw error;
        rejected.add(boardId);
      }
    }
    return rows.filter(({boardId}) => readable.has(boardId));
  }

  async sprintBoard(client:PoolClient, actor:Actor, plan:Plan, projectId:string, sprintId:string, issueId?:string) {
    const [sprint] = await this.allowedSprints(client,actor,plan,projectId,sprintId);
    if (!sprint) throw planNotFound();
    const board = await this.boards.readable(actor,sprint.boardId,client);
    if (issueId && board.filterId) {
      const values:unknown[] = [];
      const bind = (value:unknown) => '$' + values.push(value);
      const rows = await this.boards.matchedRows(actor,board,client,[issueId]);
      if (!(await client.query(`SELECT 1 FROM (${rows(bind)}) matched LIMIT 1`,values)).rowCount) throw planNotFound();
    }
    return board;
  }

  async validateParent(client:PoolClient, actor:Actor, plan:Plan, scenario:string, projectId:string, type:IssueType, parentId:string|null) {
    if (!parentId) return this.hierarchy.assertPlacement(projectId,type,null);
    const scope = await this.items.workItemScope(client,actor,plan,[parentId]);
    const projects = await this.items.sourceProjects(client,actor,plan);
    const parents = draftIssueScope(scope,scenario,this.plans.access,actor,projects,[parentId]);
    const {rows:[parent]} = await client.query<{
      id:string;projectId:string;parentId:string|null;type:IssueType;
    }>(`SELECT i.id,i.project_id AS "projectId",i.parent_id AS "parentId",
      jsonb_build_object('hierarchyLevel',t.hierarchy_level,'subtask',t.subtask,'epic',t.epic) AS type
      FROM (${parents.sql}) i JOIN issue_types t ON t.id=i.type_id`,[...parents.values]);
    if (!parent) throw planNotFound();
    this.hierarchy.assertPlacement(projectId,type,parent);
  }

  async stage(tx:Transaction, actor:Actor, plan:Plan, scenario:string, input:PlanDraftCreate) {
    const {client} = tx;
    const {projectId,sprintId} = input;
    await this.requireProject(client,actor,plan,projectId);
    const {rows:[type]} = await client.query<IssueType>(`
      SELECT id,name,position,epic,subtask,catalogue_id AS "catalogueId",hierarchy_level AS "hierarchyLevel"
      FROM issue_types WHERE project_id=$1 AND available AND
      (CASE WHEN $2::uuid IS NULL THEN is_default ELSE id=$2 OR catalogue_id=$2 END)`,
    [projectId,input.issue.typeId ?? null]);
    if (!type) throw planNotFound();
    await this.validateParent(client,actor,plan,scenario,projectId,type,input.issue.parentId ?? null);
    if (sprintId) {
      if (type.subtask) throw new ApiError(400,'SUBTASK_SPRINT_INHERITED','Subtasks inherit the parent sprint');
      await this.sprintBoard(client,actor,plan,projectId,sprintId);
    }
    const {rows:[priority]} = await client.query<{id:string}>(`
      SELECT id FROM project_issue_priorities WHERE project_id=$1 AND
      (CASE WHEN $2::uuid IS NULL THEN is_default ELSE id=$2 END)`,
    [projectId,input.issue.priorityId ?? null]);
    if (!priority) throw planNotFound();
    const statusId = await this.workflow.initialStatus({id:projectId},type,client);
    if (!statusId) throw planNotFound();
    const issue = await this.validateFields(client,actor,projectId,{...input.issue,typeId:type.id,priorityId:priority.id,statusId});
    const {rows:[row]} = await client.query<{id:string}>(`
      INSERT INTO plan_draft_creates(scenario_id,project_id,author_id,issue,sprint_id)
      VALUES($1,$2,$3,$4,$5) RETURNING id`,[scenario,projectId,actor.id,issue,sprintId ?? null]);
    return row!.id;
  }

  async validateFields(client:PoolClient,actor:Actor,projectId:string,body:PlanDraftCreate['issue']) {
    const issue = parseIssueCreation(body);
    if (issue.assigneeId !== undefined) {
      await this.plans.access.requireProject(actor,'issue.assign',projectId,client,undefined,'write');
      if (issue.assigneeId) {
        const {rowCount} = await client.query(
          `SELECT 1 FROM users u WHERE u.id=$1 AND ${selectablePerson('u')}`,[issue.assigneeId],
        );
        if (!rowCount || !await this.plans.access.can(
          {id:issue.assigneeId,sysadmin:false,sessionId:''},'issue.assignable',{projectId},client,
        )) throw planNotFound();
      }
    }
    const team = issue.extensions.team;
    if (team && (!await this.plans.access.can(actor,'teams.view',{},client,'read') || !(await client.query(
      'SELECT 1 FROM teams WHERE id=$1 AND archived_at IS NULL',[team],
    )).rowCount)) throw planNotFound();
    return issue;
  }

  async assign(tx:Transaction, actor:Actor, plan:Plan, issueId:string, projectId:string, sprintId:string|null, current:string|null) {
    if (current === sprintId) return;
    const {client} = tx;
    const issue = await this.reader.find(actor,{id:issueId},client);
    if (issue.type.subtask) throw new ApiError(400,'SUBTASK_SPRINT_INHERITED','Subtasks inherit the parent sprint');
    await this.plans.access.requireProject(actor,'board.rank',projectId,client,undefined,'write');
    let board:Awaited<ReturnType<BoardConfig['readable']>>;
    if (sprintId) board = await this.sprintBoard(client,actor,plan,projectId,sprintId,issueId);
    else {
      const {rows:[origin]} = await client.query<{id:string}>('SELECT board_id AS id FROM board_sprints WHERE id=$1',[current]);
      if (!origin) throw planNotFound();
      board = await this.boards.readable(actor,origin.id,client);
    }
    if ((await this.sprints.assign(tx,board,actor,[issueId],sprintId)).size)
      tx.publish({type:'issue.updated',payload:{issueId,projectId,actorId:actor.id,fields:['sprint']}});
  }

  async commit(tx:Transaction, actor:Actor, plan:Plan, create:DraftCreation, parentId:NewIssue['parentId']) {
    await this.requireProject(tx.client,actor,plan,create.projectId);
    const {statusId:_,...body} = create.issue;
    const {id} = await this.issues.createInTransaction(tx,actor,create.projectId,{...body,parentId});
    if (create.sprintId) await this.assign(tx,actor,plan,id,create.projectId,create.sprintId,null);
    return id;
  }
}
