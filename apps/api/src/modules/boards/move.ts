import { Inject, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Actor, ApiErrorBody, Board, BoardEpicAssignment, BoardIssue, BoardMove, BoardMoveResult, BoardTransitionSnapshot, IssueTransition } from '@taskcup/shared';
import { AccessService, ApiError, Database, visibleIssues, type Transaction } from '../../core';
import {lockIssueConfiguration, lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {withWorkflowChecks} from '../../core/workflow-checks';
import {requireLiveMutationToken} from '../../core/token-admission';
import { IssueReader, Issues, IssueTransitionPolicy, IssueTransitions, issueVersionSql, recordIssueChangesFrom, type FoundIssue } from '../issues';
import { liveWorkflowRevision } from '../workflow';
import { BoardConfig, columnMissing, requireBoardVersion, type BoardDetails, type BoardRecord } from './config';
import { BoardRead } from './read';
import { BoardRanks } from './ranks';
import { BoardSprints } from './sprints';

async function lockIssueOrder(tx: Transaction, projectId: string) {
  await tx.client.query('SELECT project_id FROM issue_counters WHERE project_id=$1 FOR UPDATE', [projectId]);
}

function requireIssuesFound(items: BoardIssue[], issueIds: string[]) {
  if (items.length !== issueIds.length) throw new ApiError(404, 'NOT_FOUND', 'Issue or rank anchor not found');
}

function cardsByProject(items: BoardIssue[], projectFor: (id: string) => string) {
  const groups = new Map<string, BoardIssue[]>();
  for (const item of items) {
    const project = projectFor(item.id);
    const group = groups.get(project);
    if (group) group.push(item);
    else groups.set(project, [item]);
  }
  return groups;
}

const screenRevision = (screen: NonNullable<IssueTransition['screen']>) =>
  createHash('sha256').update(JSON.stringify(screen)).digest('hex');

@Injectable()
export class BoardMoves {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(BoardConfig) private readonly config: BoardConfig,
    @Inject(BoardRead) private readonly read: BoardRead,
    @Inject(BoardRanks) private readonly ranks: BoardRanks,
    @Inject(BoardSprints) private readonly sprints: BoardSprints,
    @Inject(Issues) private readonly issues: Issues,
    @Inject(IssueReader) private readonly issueReader: IssueReader,
    @Inject(IssueTransitions) private readonly transitions: IssueTransitions,
    @Inject(IssueTransitionPolicy) private readonly transitionPolicy: IssueTransitionPolicy,
  ) {}

  async move(actor: Actor, boardId: string, input: BoardMove, options: {keepUnanchoredRank?:boolean} = {}): Promise<BoardMoveResult> {
    const move=()=>this.db.transaction<BoardMoveResult>(async (tx) => {
      const {client} = tx;
      if (input.columnId) await lockIssueConfiguration(client);
      const board = await this.config.readable(actor, boardId, client, true);
      if (!input.transition) requireBoardVersion(board, input.version);
      const anchorIds = [input.beforeId, input.afterId].filter((id): id is string => id !== undefined);
      const ids = [...input.issueIds, ...anchorIds];
      const {current, locked} = await this.lockCards(tx, actor, board, ids, input);
      const dragged = new Set(input.issueIds);
      const items = current.filter(({id}) => dragged.has(id));
      const anchors = current.filter(({id}) => !dragged.has(id));
      const projectFor = (id: string) => locked.get(id)!.projectId;
      for (const [projectId, cards] of cardsByProject(items, projectFor)) {
        const ids = cards.map(({id}) => id);
        if ((await this.access.workflowAllowedIssues(actor, 'board.rank', projectId, ids, client)).size !== ids.length)
          throw new ApiError(403, 'FORBIDDEN', 'Permission denied');
      }
      this.requireRankPlacement(items, input);
      const settings = input.columnId && !input.rankWithin ? await this.config.layout(actor, board, client) : undefined;
      const issueVersion = locked.get(items[0]!.id)!.version;
      if (input.transition) {
        const item = items[0]!;
        await this.checkScreen(tx, actor, settings!, item, projectFor(item.id), issueVersion, input);
      }
      if (input.activeSprintId && items.some(({sprintId}) => sprintId !== input.activeSprintId))
        throw new ApiError(409, 'BOARD_WRONG_VIEW', 'The issue is no longer in the active sprint');
      this.validateAnchorPlacement(anchors, input);

      if (settings) {
        const selection = await this.changeColumns(tx, actor, settings, items, input, projectFor, issueVersion);
        if (selection) return selection;
      }
      let planned = new Set<string>();
      if (input.sprintId !== undefined) {
        if (items.some(({parentId}) => parentId))
          throw new ApiError(400, 'SUBTASK_SPRINT_INHERITED', 'Move the parent issue to change its subtasks’ sprint');
        planned = await this.sprints.assign(tx, board, actor, input.issueIds, input.sprintId);
      }
      const before = anchors.find(({id}) => id === input.beforeId);
      const after = anchors.find(({id}) => id === input.afterId);
      const rerank = !options.keepUnanchoredRank || !!before || !!after;
      for (const [projectId, moved] of cardsByProject(items, projectFor)) {
        await requireLiveMutationToken(client, actor, projectId);
        if (rerank) {
          const {rebalanced} = await this.ranks.move(tx, projectId, moved.map(({id}) => id), {
            beforeId: before && projectFor(before.id) === projectId ? before.id : undefined,
            afterId: after && projectFor(after.id) === projectId ? after.id : undefined,
            beforeRank: before && projectFor(before.id) !== projectId ? before.rank : undefined,
            afterRank: after && projectFor(after.id) !== projectId ? after.rank : undefined,
          });
          this.publishRankRebalances(tx,projectId,rebalanced);
        }
        for (const {id} of moved) {
          const fields = [...(rerank ? ['rank'] : []),...(planned.has(id) ? ['sprint'] : [])];
          if (fields.length) tx.publish({
            type: 'issue.updated',
            payload: {projectId, issueId: id, actorId: actor.id, fields},
          });
        }
      }
      const result = await this.read.select(actor, board, input.issueIds, client);
      if (input.sprintId !== undefined) await this.read.withSubtasks(actor, board, result, client);
      return {kind: 'moved', items: result};
    });
    return input.columnId ? withWorkflowChecks(this.db,move) : move();
  }

  async rank(actor: Actor, issueIds: string[], anchors: {beforeId?:string;afterId?:string}, epicsOnly = false) {
    await this.db.transaction(async tx => {
      const {client} = tx;
      const ids = [...issueIds, anchors.beforeId, anchors.afterId].filter((id): id is string => Boolean(id));
      const visibility = visibleIssues(this.access, actor);
      const current = () => client.query<{id:string;projectId:string;rank:string}>(
        `SELECT id,project_id AS "projectId",board_rank AS rank FROM (${visibility.sql}) i
         WHERE id=ANY($${visibility.values.length + 1}::uuid[]) AND board_rank IS NOT NULL
         ${epicsOnly ? 'AND EXISTS (SELECT FROM issue_types t WHERE t.id=i.type_id AND t.epic)' : ''}`, [...visibility.values, ids],
      );
      await this.access.lockPermissionChanges(client, 'shared');
      const {rows} = await current();
      if (rows.length !== ids.length) throw new ApiError(404, 'NOT_FOUND', 'Issue or rank anchor not found');
      const projectId = rows[0]!.projectId;
      if (rows.some(issue => issue.projectId !== projectId))
        throw new ApiError(400, 'INVALID_INPUT', 'Rank issues and the anchor within one project');
      await this.access.requireProject(actor, 'board.rank', projectId, client, undefined, 'write');
      await this.access.requireProject(actor, 'board.view', projectId, client, undefined, 'read');
      await lockIssueOrder(tx, projectId);
      await client.query('SELECT id FROM issues WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [ids]);
      const {rows:locked} = await current();
      if (locked.length !== ids.length || locked.some(issue => issue.projectId !== projectId))
        throw new ApiError(404, 'NOT_FOUND', 'Issue or rank anchor not found');
      await requireLiveMutationToken(client, actor, projectId);
      const {rebalanced: rebalancedIssueIds} = await this.ranks.move(tx, projectId, issueIds, anchors);
      if (issueIds.length === 1) {
        this.publishRankRebalances(tx,projectId,rebalancedIssueIds);
        tx.publish({type:'issue.updated',payload:{projectId,issueId:issueIds[0]!,actorId:actor.id,fields:['rank']}});
        return;
      }
      const previous = new Map(locked.map(({id,rank}) => [id,rank]));
      await recordIssueChangesFrom(tx,actor.id,{
        sql:`SELECT old.id AS issue_id,'rank'::text AS field,to_jsonb(old.rank) AS before,to_jsonb(i.board_rank) AS after
          FROM unnest($1::uuid[],$2::text[]) old(id,rank) JOIN issues i ON i.id=old.id
          WHERE old.rank IS DISTINCT FROM i.board_rank`,
        values:[issueIds,issueIds.map(id => previous.get(id)!)],
      });
      tx.publish({type:'rest.rank.changed',payload:{projectId,actorId:actor.id,issueIds,rebalancedIssueIds}});
    });
  }

  private publishRankRebalances(tx: Transaction, projectId: string, ids: string[]) {
    for (const issueId of ids) tx.publish({type:'board.rank.rebalanced',payload:{projectId,issueId}});
  }

  async assignEpic(actor: Actor, boardId: string, input: BoardEpicAssignment): Promise<BoardMoveResult> {
    return this.db.transaction(async (tx) => {
      const {client} = tx;
      await lockIssueConfiguration(client);
      const board = await this.config.readable(actor, boardId, client, true);
      const {current, locked} = await this.lockCards(tx, actor, board, input.issueIds, undefined, true);
      for (const {id} of current)
        await this.access.requireProject(actor, 'issue.edit', locked.get(id)!.projectId, client, id, 'write');
      if (input.epicId) {
        const epic = await this.issueReader.find(actor, {id: input.epicId}, client);
        if (!epic.type.epic || current.some(({id}) => locked.get(id)!.projectId !== epic.projectId))
          throw new ApiError(404, 'NOT_FOUND', 'Epic not found in this project');
        if (board.filterId) {
          const matches = await this.config.matchedRows(actor, board, client, [epic.id]);
          const values: unknown[] = [];
          const sql = matches(value => '$' + values.push(value));
          if (!(await client.query(`SELECT 1 FROM (${sql}) matched`, values)).rowCount)
            throw new ApiError(404, 'NOT_FOUND', 'Epic not found');
        }
      }
      for (const {id} of current)
        await this.issues.apply(actor, {id}, {parentId: input.epicId});
      const result = await this.read.select(actor, board, input.issueIds, client);
      return {kind: 'moved', items: await this.read.withSubtasks(actor, board, result, client)};
    });
  }

  private async lockCards(tx: Transaction, actor: Actor, board: BoardRecord, ids: string[], move?: BoardMove, edit = false) {
    const {client} = tx;
    let projects = [board.projectId];
    const rankedProjects = new Set(projects);
    if (board.filterId) {
      requireIssuesFound(await this.read.select(actor, board, ids, client), ids);
      const {rows} = await client.query<{id: string; projectId: string}>(
        'SELECT id,project_id AS "projectId" FROM issues WHERE id=ANY($1::uuid[])', [ids],
      );
      projects = [...new Set(rows.map(({projectId}) => projectId))].sort();
      rankedProjects.clear();
      const movedIds = new Set(move?.issueIds);
      for (const {id, projectId} of rows)
        if (movedIds.has(id)) rankedProjects.add(projectId);
    }
    const changesColumn = !!move?.columnId && !move.rankWithin;
    const configurationProjects = edit ? projects : changesColumn ? [...rankedProjects].sort() : [];
    for (const projectId of configurationProjects) await lockProjectIssueConfiguration(client, projectId);
    const workflowLocks = new Map<string, Awaited<ReturnType<IssueTransitionPolicy['transitionWriteLocks']>>>();
    if (changesColumn)
      for (const projectId of configurationProjects)
        workflowLocks.set(projectId, await this.transitionPolicy.transitionWriteLocks(projectId, move.statusId, client));
    await this.access.lockPermissionChanges(client,
      [...workflowLocks.values()].some(locks => locks?.security) ? 'exclusive' : 'shared');
    if (move) for (const projectId of [...rankedProjects].sort())
      await this.access.requireProject(actor, 'board.rank', projectId, client, undefined, 'write');
    // Workflow publication takes the scheme lock before changing issue statuses.
    for (const [projectId, locks] of workflowLocks)
      await this.transitionPolicy.lockSchemeForUpdate(projectId, client, locks?.version);
    for (const projectId of projects) await lockIssueOrder(tx, projectId);
    if (move?.sprintId !== undefined || move?.activeSprintId || move?.rankWithin?.sprintId !== undefined) {
      await this.sprints.lockForMove(tx, [move.activeSprintId, move.sprintId, move.rankWithin?.sprintId], ids);
      if (move.activeSprintId) await this.sprints.requireActive(tx, actor, board, move.activeSprintId);
    }
    const {rows} = await client.query<{id: string; projectId: string; version: string}>(
      `SELECT id,project_id AS "projectId",${issueVersionSql('updated_at')} AS version FROM issues
       WHERE id=ANY($1::uuid[]) AND project_id=ANY($2::uuid[]) ORDER BY id FOR UPDATE`,
      [ids, projects],
    );
    const locked = new Map(rows.map(row => [row.id, row]));
    // The project locks and board.rank above cover the projects read before the row lock.
    if (move && rows.some(({id, projectId}) => move.issueIds.includes(id) && !rankedProjects.has(projectId)))
      throw new ApiError(409, 'ISSUE_MOVE_STALE', 'Work item location changed. Reopen it before editing.');
    // Locked cards only decide the move; the response reads them again with time tracking.
    const current = (await this.read.select(actor, board, ids, client, true, false)).filter(({id}) => locked.has(id));
    requireIssuesFound(current, ids);
    return {current, locked};
  }

  private requireRankPlacement(items: BoardIssue[], {rankWithin, issueIds, columnId}: BoardMove) {
    if (!rankWithin) return;
    const statuses = new Map(issueIds.map((id, index) => [id, rankWithin.statusIds[index]]));
    if (items.some(item => item.statusId !== statuses.get(item.id) ||
        (columnId && item.columnId !== columnId) ||
        (rankWithin.sprintId !== undefined && item.sprintId !== rankWithin.sprintId)))
      throw new ApiError(409, 'BOARD_RANK_STALE', 'The cards changed position. Review the board and try again.');
  }

  private validateAnchorPlacement(anchors: BoardIssue[], {columnId, sprintId, activeSprintId, rankWithin}: BoardMove) {
    const expectedSprint = activeSprintId ?? (rankWithin ? rankWithin.sprintId : sprintId);
    if (anchors.some((anchor) => (columnId && anchor.columnId !== columnId) ||
      (expectedSprint !== undefined && anchor.sprintId !== expectedSprint)))
      throw new ApiError(409, 'RANK_ANCHORS_CHANGED', 'The tasks next to this position moved. Reload the board and try again.');
  }

  private async checkScreen(tx: Transaction, actor: Actor, board: BoardRecord & Pick<BoardDetails, 'columns' | 'statuses'>, item: BoardIssue, projectId: string, issueVersion: string, input: BoardMove) {
    const {client} = tx;
    const previous = input.transition!;
    const workflowRevision = await liveWorkflowRevision(client, projectId);
    const {statusId, columnId} = item;
    const samePlacement = statusId === previous.statusId && columnId === previous.columnId;
    if (samePlacement && workflowRevision !== previous.workflowRevision)
      throw new ApiError(409, 'WORKFLOW_STALE', 'The published workflow scheme changed during this transition');
    if (samePlacement && issueVersion === previous.issueVersion && columnId !== input.columnId) {
      requireBoardVersion(board, input.version);
      return;
    }

    const statusName = board.statuses.find(({id}) => id === statusId)?.name;
    const target = board.columns.find(({id}) => id === input.columnId);
    let retry: BoardTransitionSnapshot | undefined;
    if (columnId !== input.columnId && board.version === input.version && workflowRevision === previous.workflowRevision &&
        target?.statusIds.includes(input.statusId!) && await this.access.can(actor, 'issue.transition', {projectId, issueId: item.id}, client)) {
      const issue = await this.issueReader.find(actor, {id: item.id}, client);
      const candidates = board.statuses.filter(({id}) => id === input.statusId && id !== issue.statusId);
      const [destination] = await this.transitionPolicy.availableStatuses(issue, candidates, actor, client);
      if (destination && 'screen' in destination && destination.screen &&
          screenRevision(destination.screen) === previous.screenRevision)
        retry = {...previous, statusId, columnId, issueVersion};
    }
    throw new ApiError(409, 'BOARD_CARD_MOVED', 'The card has already been moved', {
      statusId, statusName, columnId, ...(retry ? {retry} : {}),
    });
  }

  private async changeColumns(
    tx: Transaction, actor: Actor, board: Pick<Board, 'columns' | 'statuses'>, items: BoardIssue[], input: BoardMove,
    projectFor: (id: string) => string, issueVersion: string,
  ) {
    const {client} = tx;
    const column = board.columns.find(({id}) => id === input.columnId);
    if (!column) throw columnMissing();
    const dropping = items.filter(({columnId}) => columnId !== column.id);
    if (!dropping.length) {
      if (input.statusId && !column.statusIds.includes(input.statusId)) throw this.unavailable();
      if (input.fields) throw new ApiError(400, 'INVALID_INPUT', 'Transition fields require a column change');
      return;
    }
    const desired = new Set(column.statusIds);
    const candidates = board.statuses.filter(({id}) => desired.has(id));
    const groups = cardsByProject(dropping, projectFor);
    const destinations = new Map<string, IssueTransition>();
    const lockedIssues = new Map<string, FoundIssue>();
    for (const [projectId, group] of groups) {
      const availability = new Map<string, readonly IssueTransition[]>();
      let choices = candidates;
      for (const item of group) {
        await this.access.requireProject(actor, 'issue.transition', projectId, client, item.id, 'write');
        const issue = await this.issueReader.find(actor, {id: item.id}, client);
        lockedIssues.set(item.id, issue);
        const allowed = await this.transitionPolicy.availableStatuses(issue, candidates.filter(({id}) => id !== issue.statusId),
          actor, client, {filterAppChoices:dropping.length===1 && !input.statusId});
        const wanted = input.statusId ? [input.statusId] : [...desired];
        const refusal = allowed.some(({id}) => wanted.includes(id)) ? undefined
          : await this.transitionPolicy.closedRefusal(issue, wanted, actor, client);
        if (refusal) throw refusal;
        availability.set(item.id, allowed);
        const allowedIds = new Set(allowed.map(({id}) => id));
        choices = choices.filter(({id}) => allowedIds.has(id));
      }
      if (!choices.length) throw this.unavailable();
      if (groups.size > 1 && (input.statusId || choices.length > 1))
        throw new ApiError(409, 'BOARD_TRANSITION_PROJECT_SINGLE', 'Choose the destination status separately for each project');
      if (input.statusId && !choices.some(({id}) => id === input.statusId)) throw this.unavailable();
      if (choices.length > 1 && !input.statusId) return {kind: 'chooseTransition', statuses: choices} as const;
      const statusId = input.statusId ?? choices[0]!.id;
      for (const {id} of group)
        destinations.set(id, availability.get(id)!.find(status => status.id === statusId)!);
    }
    const required = dropping.find(({id}) => destinations.get(id)!.screen);
    if (required && items.length > 1)
      throw new ApiError(409, 'BOARD_TRANSITION_SCREEN_SINGLE', 'Move each issue separately to complete its transition screen');
    if (required && !input.transition) {
      if (input.fields)
        throw new ApiError(400, 'INVALID_INPUT', 'Open the transition screen before submitting fields');
      const status = destinations.get(required.id)!;
      const transition: BoardTransitionSnapshot = {
        statusId: required.statusId, columnId: required.columnId, issueVersion,
        workflowRevision: await liveWorkflowRevision(client, projectFor(required.id)),
        screenRevision: screenRevision(status.screen!),
      };
      throw new ApiError(422, 'WORKFLOW_REQUIRED_FIELD', 'Complete the transition screen', {
        issueKey: required.key, statusId: status.id, field: status.screen?.required[0], transition, destination: status,
      });
    }
    const screen = required && destinations.get(required.id)!.screen;
    if (input.transition && (!screen || screenRevision(screen) !== input.transition.screenRevision))
      throw this.unavailable();
    for (const item of dropping) {
      const statusId = destinations.get(item.id)!.id;
      try {
        if (input.fields) await this.issues.apply(actor, {id: item.id}, {...input.fields, statusId});
        // lockCards holds the row, configuration and scheme locks; issue.transition was checked on this issue above.
        else await this.transitions.transitionLocked(lockedIssues.get(item.id)!, destinations.get(item.id)!, actor);
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        const body = error.getResponse() as ApiErrorBody;
        const {details} = body.error;
        throw error.withDetails({
          ...(details && typeof details === 'object' && !Array.isArray(details) ? details : {policyDetails: details}),
          statusId,
        });
      }
    }
  }

  private unavailable() {
    return new ApiError(409, 'ISSUE_TRANSITION_UNAVAILABLE', 'The issue cannot move to this column under its workflow');
  }
}
