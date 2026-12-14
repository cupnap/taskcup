import { ApiBody, ApiParam, ApiQuery, ApiResponse } from '../../core/api-schema';
import { Controller, Delete, Get, HttpCode, Inject, Injectable, Patch, Post, Req, UseFilters } from '@nestjs/common';
import {taskcupNumber, taskcupUnion,
  boardIdSchema, completeSprintSchema, createSprintSchema, pageResultSchema, sprintHistorySchema, sprintListSchema, sprintSchema,
  startSprintSchema, updateSprintSchema,
  type Actor, type CreateSprint, type DomainEvent, type Sprint, type SprintHistory, type SprintStatus, type UpdateSprint,
} from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { AccessService, ApiError, Database, parse, Require, UnscopedParams, wakeWorkOnCommit, type ActorRequest, type Transaction } from '../../core';
import { requireLiveMutationToken } from '../../core/token-admission';
import { queryPage } from '../../core/pagination';
import { recordIssueChangesFrom, visibleIssues } from '../issues';
import { QueryBusyFilter, QueryService } from '../query';
import { BoardConfig, type BoardRecord } from './config';
import { sprintHistoryProject } from './history-backfill';
import { retainedSprintMembership, sprintProjectIds } from './sprint-scope';

type SprintRow = Omit<Sprint, 'startedAt' | 'completedAt' | 'createdAt' | 'boardId' | 'projectId'> & {
  boardId: string | null; projectId: string; startedAt: Date | null; completedAt: Date | null; createdAt: Date;
};
type RemovedSprintRow = SprintRow & {deletionId: string};
type HistoryRow = Omit<SprintHistory, 'enteredAt' | 'leftAt'> & {enteredAt: Date; leftAt: Date | null};
type BindRows = (bind: (value: unknown) => string) => string;
type SprintScope = {status?: SprintStatus; states?: readonly SprintStatus[]; id?: string; matchedRows?: BindRows};

const sprintColumns = `id,board_id AS "boardId",project_id AS "projectId",name,goal,status,
  start_date::text AS "startDate",end_date::text AS "endDate",
  started_at AS "startedAt",completed_at AS "completedAt",created_at AS "createdAt"`;
const emptyBody = z.object({}).strict();
const sprintStartBody = taskcupUnion([startSprintSchema,emptyBody]).optional();
const deletionProgress = z.object({
  state: z.enum(['queued','running','completed','failed']), processed: taskcupNumber().int().nonnegative(),
  errorCode: z.string().nullable(),
});
const missingSprint = () => new ApiError(404, 'NOT_FOUND', 'Sprint not found');
const completedSprint = () => new ApiError(409, 'SPRINT_COMPLETED', 'Sprint is completed');
const plannedSprint = () => new ApiError(409, 'SPRINT_NOT_PLANNED', 'Select a planned sprint');

function scrum(board: BoardRecord) {
  if (board.kind !== 'scrum')
    throw new ApiError(400, 'SCRUM_BOARD_REQUIRED', 'Sprints are available on Scrum boards');
}

function sprintJson(row: SprintRow, board: BoardRecord, projectId: string | null): Sprint {
  return {
    ...row,
    boardId: board.id,
    projectId,
    startedAt: row.startedAt?.toISOString() ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

@Injectable()
export class BoardSprints {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(BoardConfig) private readonly config: BoardConfig,
    @Inject(QueryService) private readonly queries: QueryService,
  ) {}

  private async board(actor: Actor, id: string, client: PoolClient, lock = false) {
    const board = await this.config.readable(actor, id, client, lock);
    scrum(board);
    return board;
  }

  private async publicProject(actor: Actor, board: BoardRecord, client: PoolClient) {
    return !board.filterId || await this.access.can(actor, 'board.view', {projectId: board.projectId}, client, 'read')
      ? board.projectId : null;
  }

  private async forManagement(tx: Transaction, actor: Actor, boardId: string) {
    await this.access.lockPermissionChanges(tx.client, 'shared');
    const board = await this.board(actor, boardId, tx.client, true);
    await requireLiveMutationToken(tx.client, actor, board.projectId);
    await this.access.requireProject(actor, 'sprint.manage', board.projectId, tx.client);
    return board;
  }

  private async scopedSprints(actor: Actor, board: BoardRecord, client: PoolClient, scope: SprintScope) {
    const values: unknown[] = [board.id];
    const bind = (value: unknown) => '$' + values.push(value);
    const conditions = ['s.deleted_at IS NULL'];
    if (scope.status) conditions.push('s.status=' + bind(scope.status));
    if (scope.states?.length) conditions.push('s.status::text=ANY(' + bind(scope.states) + '::text[])');
    if (scope.id) conditions.push('s.id=' + bind(scope.id));
    const boardFilterRows = scope.matchedRows ??
      (board.filterId ? await this.config.matchedRows(actor, board, client) : undefined);
    const membership = boardFilterRows
      ? boardFilterRows(bind)
      : this.projectIssueRows(actor, board.projectId, bind);
    // Own sprints remain discoverable before their first issue. For other
    // sprints the existence probe starts at the sprint membership index.
    return {
      sql: `FROM board_sprints s WHERE ${conditions.join(' AND ')} AND CASE WHEN s.board_id=$1 THEN true ELSE EXISTS (
        SELECT 1 FROM board_sprint_history h
        JOIN LATERAL (
          SELECT v.id FROM (${membership}) v WHERE v.id=h.issue_id AND v.project_id=${sprintHistoryProject('h','s')} LIMIT 1
        ) matched ON true
        WHERE h.sprint_id=s.id AND NOT h.subtask AND ${retainedSprintMembership}
      ) END`,
      values,
    };
  }

  private projectIssueRows(actor: Actor, projectId: string, bind: (value: unknown) => string) {
    const visible = visibleIssues(this.access, actor);
    const parameters = visible.values.map(bind);
    const sql = visible.sql.replace(/\$(\d+)/g, (_, index: string) => parameters[Number(index) - 1]!);
    return `SELECT id,project_id FROM (${sql}) i WHERE i.project_id=${bind(projectId)}`;
  }

  async visibleIds(actor: Actor, board: BoardRecord, client: PoolClient, status?: SprintStatus, id?: string, matchedRows?: BindRows) {
    if (board.kind !== 'scrum') return [];
    const scope = await this.scopedSprints(actor, board, client, {status,id,matchedRows});
    const {rows} = await client.query<{id: string}>('SELECT s.id ' + scope.sql + ' ORDER BY s.created_at,s.id', scope.values);
    return rows.map(row => row.id);
  }

  private async lockSprints(tx: Transaction, ids: string[]) {
    await tx.client.query('SELECT id FROM board_sprints WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [ids]);
  }

  async lockForMove(tx: Transaction, explicit: (string | null | undefined)[], issueIds: string[]) {
    const {rows} = await tx.client.query<{id: string}>(
      'SELECT DISTINCT board_sprint_id AS id FROM issues WHERE id=ANY($1::uuid[]) AND board_sprint_id IS NOT NULL', [issueIds],
    );
    const ids = [...rows.map(({id}) => id), ...explicit.filter((id): id is string => !!id)];
    if (ids.length) await this.lockSprints(tx, ids);
  }

  private async find(tx: Transaction, actor: Actor, board: BoardRecord, id: string) {
    const scope = await this.scopedSprints(actor, board, tx.client, {id});
    const {rows: [row]} = await tx.client.query<SprintRow>('SELECT ' + sprintColumns + ' ' + scope.sql, scope.values);
    if (!row) throw missingSprint();
    return row;
  }

  private async requireManagementScope(tx: Transaction, actor: Actor, board: BoardRecord, sprint?: SprintRow,
    membership: 'open' | 'retained' | 'deleting' = 'open',
    currentProjects: readonly string[] = [],
  ) {
    const {client} = tx;
    const projects = new Set([board.projectId, ...currentProjects]);
    if (sprint) {
      projects.add(sprint.projectId);
      if (membership === 'retained') {
        // Legacy rows without a project belong to the sprint's project, which is already in the set.
        for (const id of await sprintProjectIds(client, sprint.id, 'retained')) projects.add(id);
      } else {
        // A retry also covers projects with issues moved by a committed batch.
        const members = membership === 'open' ? 'h.left_at IS NULL'
          : `${retainedSprintMembership} OR h.left_at >= (SELECT deleted_at FROM board_sprints WHERE id=$1)`;
        const {rows} = await client.query<{id: string}>(
          `SELECT DISTINCT ${sprintHistoryProject('h')} AS id FROM board_sprint_history h
           WHERE h.sprint_id=$1 AND (${members})`, [sprint.id],
        );
        for (const {id} of rows) projects.add(id);
      }
    }
    const origin = sprint?.boardId && sprint.boardId !== board.id ? [sprint.boardId] : [];
    const scopeBoards = [...origin, ...(board.filterId ? [board.id] : [])];
    if (scopeBoards.length) {
      const {rows: filters} = await client.query<{q: string; publishedProject: string | null}>(
        `SELECT f.q,CASE WHEN f.share_kind='public' THEN f.project_id END AS "publishedProject"
         FROM boards b JOIN query_saved_filters f ON f.id=b.filter_id
         WHERE b.id=ANY($1::uuid[]) ORDER BY f.id FOR SHARE OF f`, [scopeBoards],
      );
      // Configuration may refer to projects currently containing no sprint work.
      // Validate their permissions without disclosing the origin board's filter.
      try {
        for (const {q, publishedProject} of filters) {
          const scope = await this.queries.boardProjectScope(client, actor, q, publishedProject);
          const {rows} = await client.query<{id: string}>(scope.sql, [...scope.values]);
          for (const {id} of rows) projects.add(id);
        }
      } catch (error) {
        if (error instanceof ApiError && error.getStatus()===400)
          throw new ApiError(403, 'FORBIDDEN', 'Permission denied');
        throw error;
      }
    }
    for (const id of [...projects].sort()) {
      await requireLiveMutationToken(client, actor, id);
      try {
        await this.access.requireProject(actor, 'sprint.manage', id, client);
      } catch (error) {
        if (error instanceof ApiError && error.getStatus()===404)
          throw new ApiError(403, 'FORBIDDEN', 'Permission denied');
        throw error;
      }
    }
  }

  private async requireEditableMembers(tx: Transaction, actor: Actor, sprintId: string, projects: string[]) {
    if (!projects.length) return;
    const access = this.access.issueVisibilityGroups(actor, projects, 'denied');
    const grant = this.access.issueReadGrantScope(actor, 'issue.edit', projects);
    const workflow = this.access.issueWorkflowGrantScope(actor, 'issue.edit');
    if (!access) return this.requireEditableMembersWithVisibility(tx, actor, sprintId, grant, workflow);

    const values: unknown[] = [sprintId, projects, actor.id];
    const append = (scope: {sql: string; values: readonly unknown[]}) => {
      const offset = values.length;
      values.push(...scope.values);
      return scope.sql.replace(/\$(\d+)/g, (_, index: string) => '$' + (offset + Number(index)));
    };
    const members = 'FROM issues i WHERE i.board_sprint_id=$1 AND i.project_id=g.id AND i.deleted_at IS NULL';
    // Most projects grant view and edit directly. Probe the sprint index for
    // exceptions and read author or assignee only for grants that depend on them.
    const {rowCount} = await tx.client.query(
      `WITH grants AS MATERIALIZED (
         SELECT p.id,coalesce(v.project_wide,false) AS view_all,v.author AS view_author,v.assignee AS view_assignee,
           coalesce(e.general,false) AS edit_all,e.author AS edit_author,e.assignee AS edit_assignee,v.security_levels
         FROM unnest($2::uuid[]) p(id)
         LEFT JOIN (${append(access)}) v USING(id) LEFT JOIN (${append(grant)}) e USING(id)
       ), workflow AS MATERIALIZED (${append(workflow)})
       SELECT 1 FROM grants g
       WHERE EXISTS (SELECT 1 ${members} AND i.archived_at IS NOT NULL)
          OR EXISTS (
            SELECT 1 FROM unnest(g.security_levels) denied(id)
            CROSS JOIN LATERAL (
              SELECT 1 ${members} AND i.archived_at IS NULL AND i.security_level_id=denied.id LIMIT 1
            ) restricted
          )
          OR CASE WHEN g.view_all AND g.edit_all THEN false ELSE EXISTS (
            SELECT 1 ${members}
            AND ((g.view_all OR g.view_author AND i.author_id=$3 OR g.view_assignee AND i.assignee_id=$3) IS NOT TRUE
              OR (g.edit_all OR g.edit_author AND i.author_id=$3 OR g.edit_assignee AND i.assignee_id=$3) IS NOT TRUE)
          ) END
          OR EXISTS (
            SELECT 1 FROM workflow w JOIN issues i ON (i.project_id,i.status_id)=(w.project_id,w.status_id)
            WHERE w.project_id=g.id AND i.board_sprint_id=$1 AND i.deleted_at IS NULL
              AND (w.general OR w.author AND i.author_id=$3 OR w.assignee AND i.assignee_id=$3) IS NOT TRUE
          )
       LIMIT 1`, values,
    );
    if (rowCount) throw new ApiError(403, 'FORBIDDEN', 'Permission denied');
  }

  private async requireEditableMembersWithVisibility(tx: Transaction, actor: Actor, sprintId: string,
    grant: ReturnType<AccessService['issueReadGrantScope']>,
    workflowGrant: ReturnType<AccessService['issueWorkflowGrantScope']>,
  ) {
    const visible = visibleIssues(this.access, actor);
    const values: unknown[] = [...visible.values];
    const bind = (value: unknown) => '$' + values.push(value);
    const bindScope = ({sql, values}: {sql: string; values: readonly unknown[]}) => {
      const params = values.map(bind);
      return sql.replace(/\$(\d+)/g, (_, index: string) => params[Number(index) - 1]!);
    };
    const grants = bindScope(grant);
    const workflow = bindScope(workflowGrant);
    const id = bind(sprintId);
    const person = bind(actor.id);
    const allowed = (alias: string) =>
      `(${alias}.general OR ${alias}.author AND i.author_id=${person} OR ${alias}.assignee AND i.assignee_id=${person})`;
    const {rowCount} = await tx.client.query(
      `WITH grants AS MATERIALIZED (${grants}), workflow AS MATERIALIZED (${workflow}),
       visible AS NOT MATERIALIZED (${visible.sql})
       SELECT 1 FROM issues i LEFT JOIN grants g ON g.id=i.project_id
       LEFT JOIN workflow w ON (w.project_id,w.status_id)=(i.project_id,i.status_id)
       LEFT JOIN (SELECT id FROM visible WHERE board_sprint_id=${id}) v ON v.id=i.id
       WHERE i.board_sprint_id=${id} AND i.deleted_at IS NULL
         AND (${allowed('g')} IS NOT TRUE OR v.id IS NULL
           OR (w.status_id IS NOT NULL AND ${allowed('w')} IS NOT TRUE))
       LIMIT 1`, values,
    );
    if (rowCount) throw new ApiError(403, 'FORBIDDEN', 'Permission denied');
  }

  async requireActive(tx: Transaction, actor: Actor, board: BoardRecord, id: string) {
    if ((await this.find(tx, actor, board, id)).status !== 'active')
      throw new ApiError(409, 'SPRINT_COMPLETED', 'The active sprint changed. Open the current sprint before moving issues.');
  }

  async requireInlineDestination(tx: Transaction, actor: Actor, board: BoardRecord, id: string, active: boolean) {
    scrum(board);
    const sprint = await this.find(tx, actor, board, id);
    if (sprint.projectId !== board.projectId) throw missingSprint();
    if (active && sprint.status !== 'active' || sprint.status === 'completed') throw completedSprint();
  }

  private event(type: 'sprint.created' | 'sprint.changed' | 'sprint.started' | 'sprint.completed' | 'sprint.deleted',
    board: BoardRecord, sprint: SprintRow, actor: Actor): DomainEvent {
    return {type, payload: {
      projectId: sprint.projectId, boardId: sprint.boardId ?? board.id, sprintId: sprint.id, actorId: actor.id,
    }};
  }

  async list(actor: Actor, boardId: string, query: unknown) {
    const page = parse(sprintListSchema, query);
    return this.db.transaction(async ({client}) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const board = await this.board(actor, boardId, client);
      const scope = await this.scopedSprints(actor, board, client, {status: page.status});
      const result = await queryPage<SprintRow>(this.db, {
        sql: 'SELECT ' + sprintColumns + ' ' + scope.sql, values: scope.values,
        cursorContext: JSON.stringify(['board-sprints', actor.id, boardId, page.status]),
      }, page, {keys: [{column: 'createdAt'}], id: {column: 'id'}}, client);
      const projectId = await this.publicProject(actor, board, client);
      return {...result, items: result.items.map(sprint => sprintJson(sprint, board, projectId))};
    });
  }

  async restList(actor: Actor, boardId: string, page: {limit:number;cursor?:string;count?:boolean}, states?: readonly SprintStatus[]) {
    return this.db.transaction(async ({client}) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const board = await this.board(actor, boardId, client);
      const scope = await this.scopedSprints(actor, board, client, {states});
      const result = await queryPage<SprintRow & {stateOrder:number}>(this.db, {
        sql: `SELECT ${sprintColumns},CASE s.status WHEN 'completed' THEN 0 WHEN 'active' THEN 1 ELSE 2 END AS "stateOrder" ${scope.sql}`,
        values: scope.values,
        cursorContext: JSON.stringify(['agile.sprints',board.id,states?.slice().sort()]),
      }, page, {keys: [{column:'stateOrder'},{column:'createdAt'}], id:{column:'id'}}, client);
      return {...result, items: result.items.map(({stateOrder:_stateOrder,...row}) => ({
        sprint: sprintJson(row, board, null), originBoardId: row.boardId === board.id ? board.id : null,
      }))};
    });
  }

  async restDetail(actor: Actor, id: string) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const {rows:[origin]} = await client.query<{boardId:string|null}>(
        'SELECT board_id AS "boardId" FROM board_sprints WHERE id=$1 AND deleted_at IS NULL', [id],
      );
      if (!origin?.boardId) throw missingSprint();
      let board: BoardRecord;
      try {
        board = await this.board(actor, origin.boardId, client);
      } catch (error) {
        if (error instanceof ApiError && error.getStatus() === 404) throw missingSprint();
        throw error;
      }
      return sprintJson(await this.find(tx, actor, board, id), board, null);
    });
  }

  async create(actor: Actor, boardId: string, input: CreateSprint) {
    return this.db.transaction(async tx => {
      const board = await this.forManagement(tx, actor, boardId);
      if (board.filterId) await this.requireManagementScope(tx, actor, board);
      const {rows: [created]} = await tx.client.query<SprintRow>(
        `INSERT INTO board_sprints (project_id,board_id,name,goal,start_date,end_date)
          VALUES ($1,$2,$3,$4,$5,$6) RETURNING ${sprintColumns}`,
        [board.projectId, boardId, input.name, input.goal, input.startDate, input.endDate],
      );
      tx.publish(this.event('sprint.changed', board, created!, actor));
      tx.publish(this.event('sprint.created', board, created!, actor));
      return sprintJson(created!, board, await this.publicProject(actor, board, tx.client));
    });
  }

  async update(actor: Actor, boardId: string, sprintId: string, input: UpdateSprint, restState?: SprintStatus) {
    return this.db.transaction(async tx => {
      const board = await this.forManagement(tx, actor, boardId);
      await this.lockSprints(tx, [sprintId]);
      const current = await this.find(tx, actor, board, sprintId);
      await this.requireManagementScope(tx, actor, board, current);
      if (restState && restState !== current.status)
        throw new ApiError(409, 'SPRINT_STATE_CHANGED', 'The sprint state changed. Reload the sprint and try again.');
      const closed = current.status === 'completed';
      if (closed && restState === undefined) throw completedSprint();
      const startDate = closed || input.startDate === undefined ? current.startDate : input.startDate;
      const endDate = closed || input.endDate === undefined ? current.endDate : input.endDate;
      if (startDate && endDate && endDate < startDate)
        throw new ApiError(400, 'INVALID_INPUT', 'End date must be on or after the start date');
      const {rows: [row]} = await tx.client.query<SprintRow>(
        `UPDATE board_sprints SET name=$2,goal=$3,start_date=$4,end_date=$5
          WHERE id=$1 RETURNING ${sprintColumns}`,
        [sprintId, input.name ?? current.name, input.goal ?? current.goal, startDate, endDate],
      );
      tx.publish(this.event('sprint.changed', board, row!, actor));
      return sprintJson(row!, board, await this.publicProject(actor, board, tx.client));
    });
  }

  async start(actor: Actor, boardId: string, sprintId: string, plan?: UpdateSprint, requireDates = false) {
    return this.db.transaction(async tx => {
      const board = await this.forManagement(tx, actor, boardId);
      // Start and site settings share this lock, including when two boards
      // present the same sprint. Ordinary issue writes do not take it.
      const {rows: [setting]} = await tx.client.query<{parallel_sprints: boolean}>(
        'SELECT parallel_sprints FROM board_settings FOR UPDATE',
      );
      await this.lockSprints(tx, [sprintId]);
      const target = await this.find(tx, actor, board, sprintId);
      await this.requireManagementScope(tx, actor, board, target);
      if (target.status !== 'planned') throw plannedSprint();
      const startDate = plan?.startDate === undefined ? target.startDate : plan.startDate;
      const endDate = plan?.endDate === undefined ? target.endDate : plan.endDate;
      if (requireDates && (!startDate || !endDate || startDate > endDate))
        throw new ApiError(400, 'INVALID_INPUT', 'Set valid start and end dates before starting the sprint');
      if (!setting?.parallel_sprints) {
        const active = await this.visibleIds(actor, board, tx.client, 'active');
        const {rowCount} = await tx.client.query(
          "SELECT 1 FROM board_sprints WHERE board_id=$1 AND status='active' AND deleted_at IS NULL LIMIT 1",
          [target.boardId],
        );
        if (active.length || rowCount)
          throw new ApiError(409, 'SPRINT_ALREADY_ACTIVE', 'Complete the active sprint before starting another');
      }

      await this.lockMembers(tx, sprintId);
      await tx.client.query(
        `UPDATE board_sprint_history h SET start_points=i.story_points FROM issues i
         WHERE h.sprint_id=$1 AND h.issue_id=i.id AND h.left_at IS NULL`, [sprintId],
      );
      const {rows: [started]} = await tx.client.query<SprintRow>(
        `UPDATE board_sprints SET status='active',started_at=clock_timestamp(),name=$2,goal=$3,start_date=$4,end_date=$5
          WHERE id=$1 RETURNING ${sprintColumns}`,
        [sprintId, plan?.name ?? target.name, plan?.goal ?? target.goal, startDate, endDate],
      );
      tx.publish(this.event('sprint.changed', board, started!, actor));
      tx.publish(this.event('sprint.started', board, started!, actor));
      return sprintJson(started!, board, await this.publicProject(actor, board, tx.client));
    });
  }

  async complete(actor: Actor, boardId: string, sprintId: string, nextSprintId: string | null, input?: UpdateSprint) {
    return this.db.transaction(async tx => {
      const board = await this.forManagement(tx, actor, boardId);
      await this.lockSprints(tx, nextSprintId ? [sprintId, nextSprintId] : [sprintId]);
      const current = await this.find(tx, actor, board, sprintId);
      await this.requireManagementScope(tx, actor, board, current);
      if (current.status !== 'active')
        throw new ApiError(409, 'SPRINT_NOT_ACTIVE', 'Only an active sprint can be completed');
      if (nextSprintId && (await this.find(tx, actor, board, nextSprintId)).status !== 'planned') throw plannedSprint();
      const startDate = input?.startDate === undefined ? current.startDate : input.startDate;
      const endDate = input?.endDate === undefined ? current.endDate : input.endDate;
      if (startDate && endDate && endDate < startDate)
        throw new ApiError(400, 'INVALID_INPUT', 'End date must be on or after the start date');

      await this.lockMembers(tx, sprintId);
      const values: unknown[] = [sprintId];
      if (nextSprintId) values.push(nextSprintId);
      const carryover = nextSprintId ? "CASE WHEN s.category<>'done' THEN $2::uuid END" : 'NULL::uuid';
      const {rows: [completed]} = await tx.client.query<SprintRow>(
        `UPDATE board_sprints SET status='completed',completed_at=clock_timestamp(),name=$2,goal=$3,start_date=$4,end_date=$5
          WHERE id=$1 RETURNING ${sprintColumns}`, [sprintId,input?.name ?? current.name,input?.goal ?? current.goal,startDate,endDate],
      );
      // The history trigger uses the persisted completion time for each membership it closes.
      await recordIssueChangesFrom(tx, actor.id, {
        cte: `moved AS (
          UPDATE issues i SET board_sprint_id=${carryover},
            updated_at=clock_timestamp()
          FROM issue_statuses s WHERE s.id=i.status_id AND i.board_sprint_id=$1 AND i.deleted_at IS NULL AND i.archived_at IS NULL
          RETURNING i.id,i.board_sprint_id
        )`,
        sql: "SELECT id AS issue_id,'sprint'::text AS field,to_jsonb($1::uuid) AS before,to_jsonb(board_sprint_id) AS after FROM moved",
        values,
      });
      tx.publish(this.event('sprint.changed', board, completed!, actor));
      tx.publish(this.event('sprint.completed', board, completed!, actor));
      return sprintJson(completed!, board, await this.publicProject(actor, board, tx.client));
    });
  }

  private async lockMembers(tx: Transaction, sprintId: string) {
    // Estimates and status edits must finish before taking the sprint snapshot.
    await tx.client.query(
      `SELECT i.id FROM board_sprint_history h JOIN issues i ON i.id=h.issue_id
       WHERE h.sprint_id=$1 AND h.left_at IS NULL ORDER BY i.id FOR UPDATE OF i`, [sprintId],
    );
  }

  // The move endpoint locks sprint values and verifies visibility before calling this method.
  async assign(tx: Transaction, board: BoardRecord, actor: Actor, issueIds: string[], sprintId: string | null) {
    scrum(board);
    if (sprintId && (await this.find(tx, actor, board, sprintId)).status === 'completed') throw completedSprint();
    const {rows} = await tx.client.query<{id: string; previous: string | null}>(
      `WITH changed AS MATERIALIZED (
        SELECT id,board_sprint_id AS previous FROM issues
        WHERE id=ANY($1::uuid[]) AND deleted_at IS NULL AND archived_at IS NULL AND board_sprint_id IS DISTINCT FROM $2
      )
      UPDATE issues i SET board_sprint_id=$2,updated_at=clock_timestamp()
      FROM changed c WHERE i.id=c.id RETURNING i.id,c.previous`, [issueIds, sprintId],
    );
    if (rows.length) await recordIssueChangesFrom(tx, actor.id, {
      sql: `SELECT id AS issue_id,'sprint'::text AS field,to_jsonb(previous) AS before,to_jsonb($2::uuid) AS after
        FROM jsonb_to_recordset($1::jsonb) AS h(id uuid,previous uuid)`,
      values: [JSON.stringify(rows), sprintId],
    });
    return new Set(rows.map(({id}) => id));
  }

  async delete(actor: Actor, boardId: string, sprintId: string) {
    return this.db.transaction(async tx => {
      const board = await this.forManagement(tx, actor, boardId);
      await this.lockSprints(tx, [sprintId]);
      const {rows: [failed]} = await tx.client.query<RemovedSprintRow>(
        `SELECT sprint.*,job.id AS "deletionId" FROM board_sprint_deletions job
         CROSS JOIN (SELECT ${sprintColumns} FROM board_sprints WHERE id=$2 AND deleted_at IS NOT NULL) sprint
         WHERE job.board_id=$1 AND job.sprint_id=$2 AND job.state='failed' FOR UPDATE OF job`,
        [boardId, sprintId],
      );
      if (failed) {
        const projects = await sprintProjectIds(tx.client, sprintId, 'current');
        await this.requireManagementScope(tx, actor, board, failed, 'deleting', projects);
        await this.requireEditableMembers(tx, actor, sprintId, projects);
        await tx.client.query(`UPDATE board_sprint_deletions
           SET state='queued',attempts=0,ready_at=clock_timestamp(),error_code=NULL,
               actor_id=$2,event=jsonb_set(event,'{payload,actorId}',to_jsonb($2::uuid))
           WHERE id=$1`, [failed.deletionId, actor.id],
        );
        wakeWorkOnCommit(tx.client, 'board_sprint_deletions');
        return {id: sprintId, projectId: failed.projectId};
      }
      const row = await this.find(tx, actor, board, sprintId);
      const projects = await sprintProjectIds(tx.client, sprintId, 'current');
      await this.requireManagementScope(tx, actor, board, row, 'retained', projects);
      if (row.status === 'active') throw new ApiError(409, 'SPRINT_ACTIVE', 'Complete the active sprint before deleting it');
      await this.requireEditableMembers(tx, actor, sprintId, projects);
      await tx.client.query('UPDATE board_sprints SET deleted_at=statement_timestamp() WHERE id=$1', [sprintId]);
      await tx.client.query(`INSERT INTO board_sprint_deletions (board_id,sprint_id,actor_id,moves,event)
         VALUES ($1,$2,$3,$4::jsonb,$5::jsonb)`,
        [boardId, sprintId, actor.id, JSON.stringify([{sprintId}]), JSON.stringify(this.event('sprint.deleted', board, row, actor))],
      );
      wakeWorkOnCommit(tx.client, 'board_sprint_deletions');
      return {id: sprintId, projectId: row.projectId};
    });
  }

  async deletion(actor: Actor, boardId: string, sprintId: string) {
    return this.db.transaction(async ({client}) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const board = await this.board(actor, boardId, client);
      await this.access.requireProject(actor, 'sprint.manage', board.projectId, client, undefined, 'read');
      const {rows: [job]} = await client.query<z.infer<typeof deletionProgress>>(
        'SELECT state,processed,error_code AS "errorCode" FROM board_sprint_deletions WHERE board_id=$1 AND sprint_id=$2 AND actor_id=$3',
        [boardId, sprintId, actor.id],
      );
      if (!job) throw missingSprint();
      return job;
    });
  }

  async history(actor: Actor, boardId: string, query: unknown) {
    const page = parse(sprintHistorySchema, query);
    return this.db.transaction(async ({client}) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const board = await this.board(actor, boardId, client);
      const matched = await this.config.matchedRows(actor, board, client, [page.issueId]);
      const values: unknown[] = [];
      const issue = matched(value => '$' + values.push(value));
      if (!(await client.query('SELECT 1 FROM (' + issue + ') matched', values)).rowCount)
        throw new ApiError(404, 'NOT_FOUND', 'Issue not found');
      const boardParam = '$' + values.push(board.id);
      const result = await queryPage<HistoryRow>(this.db, {
        sql: `SELECT h.id,h.sprint_id AS "sprintId",h.issue_id AS "issueId",h.entered_at AS "enteredAt",
            h.left_at AS "leftAt",h.start_points AS "startPoints",h.end_points AS "endPoints",
            h.exit_outcome AS "exitOutcome",h.done_at_exit AS "doneAtExit",h.subtask
          FROM board_sprint_history h JOIN board_sprints s ON s.id=h.sprint_id
          JOIN (${issue}) v ON v.id=h.issue_id AND v.project_id=${sprintHistoryProject('h','s')}
          WHERE s.board_id=${boardParam} OR ${retainedSprintMembership}`,
        values,
        cursorContext: JSON.stringify(['board-sprint-history', actor.id, boardId, page.issueId]),
      }, page, {keys: [{column: 'enteredAt'}], id: {column: 'id'}}, client);
      return {
        ...result,
        items: result.items.map((row): SprintHistory => ({
          ...row, enteredAt: row.enteredAt.toISOString(), leftAt: row.leftAt?.toISOString() ?? null,
        })),
      };
    });
  }
}

@Controller('boards/:boardId')
@UseFilters(QueryBusyFilter)
export class BoardSprintsController {
  constructor(@Inject(BoardSprints) private readonly sprints: BoardSprints) {}

  @Get('sprints')
  @ApiResponse(pageResultSchema(sprintSchema))
  @Require('board.read')
  @UnscopedParams('boardId')
  list(@Req() req: ActorRequest, @ApiParam('boardId', boardIdSchema) boardId: string, @ApiQuery(sprintListSchema) query: unknown) {
    return this.sprints.list(req.actor, parse(boardIdSchema, boardId), query);
  }

  @Post('sprints')
  @ApiResponse(sprintSchema)
  @Require('sprint.configure')
  @UnscopedParams('boardId')
  create(@Req() req: ActorRequest, @ApiParam('boardId', boardIdSchema) boardId: string, @ApiBody(createSprintSchema) body: unknown) {
    return this.sprints.create(req.actor, parse(boardIdSchema, boardId), parse(createSprintSchema, body));
  }

  @Patch('sprints/:sprintId')
  @ApiResponse(sprintSchema)
  @Require('sprint.configure')
  @UnscopedParams('boardId', 'sprintId')
  update(@Req() req: ActorRequest, @ApiParam('boardId', boardIdSchema) boardId: string,
    @ApiParam('sprintId', boardIdSchema) sprintId: string, @ApiBody(updateSprintSchema) body: unknown,
  ) {
    return this.sprints.update(req.actor, parse(boardIdSchema, boardId), parse(boardIdSchema, sprintId), parse(updateSprintSchema, body));
  }

  @Post('sprints/:sprintId/start')
  @ApiResponse(sprintSchema)
  @Require('sprint.configure')
  @UnscopedParams('boardId', 'sprintId')
  @HttpCode(200)
  start(@Req() req: ActorRequest, @ApiParam('boardId', boardIdSchema) boardId: string,
    @ApiParam('sprintId', boardIdSchema) sprintId: string, @ApiBody(sprintStartBody) body: unknown,
  ) {
    const plan = emptyBody.safeParse(body ?? {}).success ? undefined : parse(startSprintSchema, body);
    return this.sprints.start(req.actor, parse(boardIdSchema, boardId), parse(boardIdSchema, sprintId), plan);
  }

  @Post('sprints/:sprintId/complete')
  @ApiResponse(sprintSchema)
  @Require('sprint.configure')
  @UnscopedParams('boardId', 'sprintId')
  @HttpCode(200)
  complete(@Req() req: ActorRequest, @ApiParam('boardId', boardIdSchema) boardId: string,
    @ApiParam('sprintId', boardIdSchema) sprintId: string, @ApiBody(completeSprintSchema) body: unknown,
  ) {
    const {nextSprintId} = parse(completeSprintSchema, body);
    return this.sprints.complete(req.actor, parse(boardIdSchema, boardId), parse(boardIdSchema, sprintId), nextSprintId);
  }

  @Delete('sprints/:sprintId')
  @Require('sprint.configure')
  @UnscopedParams('boardId', 'sprintId')
  @HttpCode(204)
  async delete(@Req() req: ActorRequest, @ApiParam('boardId', boardIdSchema) boardId: string,
    @ApiParam('sprintId', boardIdSchema) sprintId: string, @ApiQuery(emptyBody) query: unknown,
  ) {
    parse(emptyBody, query);
    await this.sprints.delete(req.actor, parse(boardIdSchema, boardId), parse(boardIdSchema, sprintId));
  }

  @Get('sprint-deletions/:sprintId')
  @Require('board.read')
  @UnscopedParams('boardId', 'sprintId')
  @ApiResponse(deletionProgress)
  deletion(@Req() req: ActorRequest, @ApiParam('boardId', boardIdSchema) boardId: string,
    @ApiParam('sprintId', boardIdSchema) sprintId: string, @ApiQuery(emptyBody) query: unknown,
  ) {
    parse(emptyBody, query);
    return this.sprints.deletion(req.actor, parse(boardIdSchema, boardId), parse(boardIdSchema, sprintId));
  }

  @Get('sprint-history')
  @Require('board.read')
  @UnscopedParams('boardId')
  history(@Req() req: ActorRequest, @ApiParam('boardId', boardIdSchema) boardId: string, @ApiQuery(sprintHistorySchema) query: unknown) {
    return this.sprints.history(req.actor, parse(boardIdSchema, boardId), query);
  }
}
