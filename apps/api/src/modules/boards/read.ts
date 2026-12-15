import type { PoolClient } from 'pg';
import {registeredPerson} from '../../core/selectable-people';
import {demoMode} from '../../core/demo-mode';
import {demoPeopleFilter} from '../../core/demo-access';
import { Inject, Injectable } from '@nestjs/common';
import type {
  Actor, BoardCardsQuery, BoardEpic, BoardFilters, BoardIssue, BoardLane, BoardOverview, Page,
} from '@taskcup/shared';
import { AccessService, ApiError, backfillReady, Database, visibleDocumentIssueRows, visibleIssueSet } from '../../core';
import { queryPage } from '../../core/pagination';
import {localeSql} from '../../core/issue-constant-text';
import { visibleIssues, type IssueConnection } from '../issues';
import { QueryService, type BoardFilterRows, type BoardRulePredicate } from '../query';
import { BoardConfig, columnMissing, type BoardDetails, type BoardRecord } from './config';
import { BoardSprints } from './sprints';
import { retainedSprintMembership } from './sprint-scope';
import type { AgileCard } from './rest-schema';
import { boardIssueCountsBackfill } from './count-backfill';
import { overviewSubtaskProjectBackfill } from './history-backfill';
import { activeSubtaskHistory, overviewSubtaskHistory } from './overview-history';
import { columnCounts, openSprintIssues, parentInProject, scrumCounts, smallOverviewProject,
  type CountRow, type SubtaskOverview } from './overview-counts';
import { kanbanPendingIssue } from './versions';
import { presentColumnAge } from './column-age';
import {boardEstimateSql, presentBoardEstimates} from './board-estimation';
import {presentBoardCards} from './card-presentation';
import {businessCategoryGrouping} from './category-grouping';
import {
  boardPresentationQueries, decorateBoardLanes, fixedLanes, laneCandidatePredicate,
  needsLaneAncestors, queryDynamicLanes, queryFixedLanes, type BoardWithLanes,
} from './lanes';

import {effectiveSprint, deletedSprints, unscheduled, epicId, cardFields, epicJoins} from './card-source';

type PageInput = {limit: number; cursor?: string; count?:boolean};
type BindRows = (bind: (value: unknown) => string, compact?: boolean) => string;
type AgileSelection = {backlog?:true;sprintId?:string;epicId?:string|'none';jql?:string};
type CardScope = {id:string|null;projectId?:string;filterId?:string|null};
type Source = {
  withVisible: string; withRows: string; issueRows: string; projectId: string | undefined; boardId: string;
  values: unknown[]; scopeValues: unknown[]; filter: string; textJoin: string; epicFilter?: string;
  projectRows?: (projectId: string) => string;
  language?: string;
};

@Injectable()
export class BoardRead {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(QueryService) private readonly queries: QueryService,
    @Inject(BoardConfig) private readonly config: BoardConfig,
    @Inject(BoardSprints) private readonly sprints: BoardSprints,
  ) {}

  // A compact source reads the narrow visible rows; only the counters, which need no heap column, ask for it.
  private source(actor: Actor, board: CardScope, filters: BoardFilters = {}, bindRows?: BindRows, bindBoard = true, compact = false): Source {
    const visibility = (compact && visibleDocumentIssueRows(this.access, actor)) || visibleIssues(this.access, actor);
    const scopeValues = [...visibility.values];
    const projectId = board.filterId || !board.projectId ? undefined : '$' + scopeValues.push(board.projectId);
    const values: unknown[] = [...scopeValues];
    const boardId = bindBoard ? '$' + values.push(board.id) : 'NULL::uuid';
    const versionFilter = filters.versionId && (filters.versionId === 'none'
      ? "NOT EXISTS (SELECT 1 FROM release_issue_versions m WHERE m.issue_id=i.id AND m.field='fixVersions')"
      : `i.id=ANY(ARRAY(SELECT issue_id FROM release_issue_versions
        WHERE field='fixVersions' AND version_id=$${values.push(filters.versionId)}))`);
    const text = filters.text && '$' + values.push(filters.text);
    const base = [
      versionFilter,
      filters.mine ? 'i.assignee_id=$' + values.push(actor.id) : '',
      filters.recent ? "i.updated_at >= CURRENT_TIMESTAMP - interval '7 days'" : '',
      filters.assigneeId === 'unassigned' ? 'i.assignee_id IS NULL'
        : filters.assigneeId ? 'i.assignee_id=$' + values.push(filters.assigneeId) : '',
      filters.label ? 'i.labels @> ARRAY[$' + values.push(filters.label) + ']::text[]' : '',
      text ? `(strpos(lower(i.title), lower(${text}::text)) > 0 OR
        strpos(lower(p.key || '-' || i.number), lower(${text}::text)) > 0)` : '',
    ].filter(Boolean);
    const epicFilter = filters.epicId === 'none' ? epicId + ' IS NULL'
      : filters.epicId ? epicId + '=$' + values.push(filters.epicId) : undefined;
    const readable = projectId ? visibility.forProject?.(projectId) ?? visibility.sql : visibility.sql;
    const withVisible = `WITH readable AS NOT MATERIALIZED (${readable}),
      visible AS NOT MATERIALIZED (
        SELECT * FROM readable ${projectId ? 'WHERE project_id=' + projectId : ''}
      )`;
    const filtered = bindRows?.((value) => '$' + values.push(value), compact);
    return {
      withVisible,
      withRows: filtered ? withVisible + ', filtered AS NOT MATERIALIZED (' + filtered + ')' : withVisible,
      issueRows: filtered ? 'filtered' : 'visible',
      projectId, boardId, values, scopeValues, filter: base.join(' AND ') || 'true',
      projectRows: board.filterId ? visibility.forProject : undefined,
      textJoin: text ? 'JOIN projects p ON p.id=i.project_id' : '', epicFilter,
      language: localeSql(actor.language),
    };
  }

  private withFilters<T>(
    actor: Actor, board: BoardRecord, ids: BoardFilters['quickFilterId'],
    read: (client: IssueConnection, filtered?: BoardFilterRows, rule?: BoardRulePredicate) => Promise<T>,
    signal?: AbortSignal, snapshot = false, rules: readonly string[] = [], additionalQuery?: string,
  ) {
    const hasFilters = !!board.filterId || !!ids?.length || !!additionalQuery;
    if (!hasFilters && !rules.length) {
      if (!snapshot) return read(this.db.pool);
      return this.db.transaction(async ({client}) => {
        await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
        return read(client);
      });
    }
    const filters = new Map(board.quickFilters.map(({id, q}) => [id, q]));
    const queries = [...(ids ?? [])].sort().map((id) => {
      const q = filters.get(id);
      if (!q) throw new ApiError(404, 'NOT_FOUND', 'Quick filter not found on this board');
      return q;
    });
    return this.queries.boardFilterSnapshot(actor, board.filterId ? null : board.projectId,
      async client => {
        const current = await this.config.readable(actor, board.id, client);
        if (current.version !== board.version)
          throw new ApiError(409, 'BOARD_VERSION_CONFLICT', 'Board settings changed. Reload the board and try again.');
        const {q, reader} = await this.config.filterContext(actor, current, client);
        return {reader, queries: [q, ...queries, additionalQuery].filter((part): part is string => !!part), rules};
      }, (client, filtered, rule) => read(client, hasFilters ? filtered : undefined, rule), signal,
    );
  }

  private groupedBoard<T extends BoardRecord>(board: T, groupBy: BoardFilters['groupBy']): BoardWithLanes<T> {
    if (groupBy === undefined) return board;
    if (board.kind !== 'business') throw new ApiError(400, 'INVALID_INPUT', 'Per-view grouping is available on business boards');
    if (groupBy === 'category') {
      const categoryGrouping = businessCategoryGrouping();
      if (!categoryGrouping || board.filterId)
        throw new ApiError(400, 'BOARD_CATEGORY_GROUPING_UNAVAILABLE', 'Business board issue categories are unavailable');
      return {...board, swimlanes: 'none', categoryGrouping};
    }
    return {...board, swimlanes: groupBy};
  }

  private cardSource(
    source: Source, predicate: string, from = source.issueRows, filteredSource = false, includeEpics = false, requireVisibleParent = true,
  ) {
    const {withVisible, withRows, boardId, language} = source;
    const ctes = from === source.issueRows || filteredSource ? withRows : withVisible;
    return `${ctes} SELECT ${cardFields(language)}
      FROM ${from} i
      JOIN projects p ON p.id=i.project_id
      JOIN issue_statuses st ON st.id=i.status_id
      JOIN issue_types t ON t.id=i.type_id
      ${language ? 'JOIN issue_type_catalogue tc ON tc.id=t.catalogue_id' : ''}
      JOIN issue_priorities priority ON priority.id=i.priority_id
      LEFT JOIN users u ON u.id=i.assignee_id
      LEFT JOIN board_column_statuses m ON m.board_id=${boardId} AND m.status_id=i.status_id
      ${epicJoins}
      LEFT JOIN board_sprints sp ON sp.id=(${effectiveSprint}) AND sp.deleted_at IS NULL
      WHERE ${includeEpics ? '' : 'NOT t.epic AND '}${requireVisibleParent ? '(NOT t.subtask OR parent.id IS NOT NULL) AND ' : ''}(${predicate})`;
  }

  private async cardPage(
    source: Source, selection: string, backlog: boolean, page: PageInput, client: IssueConnection, streamByRank: boolean,
    projectBacklog: boolean, columnRanks: boolean, laneAfterJoin = 'true', laneAncestors = false, cursorContext?: string,
  ) {
    const {withRows, values, epicFilter, projectId} = source;
    const parentVisible = epicFilter || laneAncestors ? 'parent.id IS NOT NULL' : `EXISTS (${parentInProject} OFFSET 0)`;
    const allowedType = (subtask: boolean) => `array_position(ARRAY(
      SELECT id FROM issue_types WHERE ${projectId ? 'project_id=' + projectId + ' AND ' : ''}NOT epic AND subtask=${subtask}
    ),i.type_id) IS NOT NULL`;
    const rankMember = backlog ? allowedType(false)
      : `(${allowedType(false)} OR (${allowedType(true)} AND ${parentVisible}))`;
    const member = backlog ? 'NOT t.subtask' : `NOT t.subtask OR ${parentVisible}`;
    const fromCandidates = (ordered: boolean) => ordered ? `FROM candidates i WHERE ${rankMember}` :
      `FROM candidates i JOIN issue_types t ON t.id=i.type_id
       ${epicFilter || laneAncestors ? epicJoins : ''}
       WHERE NOT t.epic AND (${member}) AND (${epicFilter ?? 'true'}) AND (${laneAfterJoin})`;
    const projectRows = source.projectRows?.('picked.project_id');
    const displayScope = projectRows ? {...source,withVisible:`WITH readable AS NOT MATERIALIZED (${projectRows})`} : source;
    const display = this.cardSource(displayScope, 'true', `(SELECT * FROM readable WHERE id=picked.id
      AND project_id=picked.project_id AND status_id=picked.status_id AND board_rank=picked.rank LIMIT 1)`);
    // Project rank streams use rank alone. Composed boards need the issue ID
    // because independent projects can have identical ranks.
    // Probe the first ranks before running broad backlog filters. Stale
    // statistics can make the full plan sort every live issue in a project.
    // A sparse result falls back to the full query with the same cursor.
    const firstProjectPage = projectBacklog && !page.cursor;
    const probeAt = streamByRank && (!projectId || firstProjectPage) ? values.push(500) : undefined;
    const probe = probeAt ? '$' + probeAt : undefined;
    const ranked = !probe ? '' : firstProjectPage ? `,rank_probe AS MATERIALIZED (
      SELECT id FROM issues WHERE project_id=${projectId}
      ORDER BY board_rank LIMIT ${probe}::int
    )` : `,rank_probe AS MATERIALIZED (
      SELECT id FROM (
        (SELECT id,board_rank FROM visible WHERE board_sprint_id IS NULL ORDER BY board_rank,id LIMIT ${probe}::int)
        UNION ALL
        (SELECT id,board_rank FROM visible WHERE board_sprint_id=ANY(${deletedSprints})
          ORDER BY board_rank,id LIMIT ${probe}::int)
      ) ranks ORDER BY board_rank,id LIMIT ${probe}::int
    )`;
    const selectionSql = probe ? `SELECT * FROM (${selection}) r
      WHERE ${probe}::int IS NULL OR r.id=ANY(ARRAY(SELECT id FROM rank_probe))` : selection;
    const pageSql = (ordered: boolean) => {
      const useProbe = ordered || !firstProjectPage;
      return `SELECT picked.id,picked.rank${columnRanks ? ',picked.status_id' : ''},
        (SELECT to_jsonb(card) FROM (${display}) card) AS card
        FROM (
          ${withRows}${useProbe ? ranked : ''}, candidates AS ${ordered ? 'NOT MATERIALIZED' : 'MATERIALIZED'} (${useProbe ? selectionSql : selection})
          SELECT i.id,i.board_rank AS rank,i.project_id,i.status_id ${fromCandidates(ordered)}
          ${ordered ? 'ORDER BY ' + (columnRanks ? 'i.status_id,' : '') + 'i.board_rank' + (projectId ? '' : ',i.id') : ''}
        ) picked`;
    };
    const pageSource = {
      sql: pageSql(streamByRank),
      values,
      // Ranks are unique within one project. Keep the previous signed
      // rank/ID cursor, while allowing the planner to use the project rank index.
      ...(projectBacklog && {constantSortColumns:['id']}),
      ...(columnRanks && {fixedSortPrefix:[{column:'status_id'}] as const}),
      cursorContext: projectBacklog
        ? (cursorContext ? JSON.stringify([cursorContext, pageSql(false)]) : pageSql(false)) : cursorContext,
    };
    const order = streamByRank && projectId && !projectBacklog ? {keys: [], id: {column: 'rank', nonNull:true}} as const
      : {keys: [{column: 'rank'}], id: {column: 'id'}} as const;
    const readPage = () => queryPage<{id: string; status_id: string; rank: string; card: BoardIssue}>(this.db, pageSource, page, order, client);
    let result = await readPage();
    if (probeAt && !result.nextCursor) {
      values[probeAt - 1] = null;
      result = await readPage();
    }
    return {...result, items: result.items.map(({card}) => ({...card, updatedAt: new Date(card.updatedAt).toISOString()}))};
  }

  async cards(actor: Actor, details: BoardDetails, query: BoardCardsQuery, signal?: AbortSignal) {
    const {columnId, sprintId} = query;
    if (columnId && !details.columns.some(({id}) => id === columnId)) throw columnMissing();
    const board = this.groupedBoard(details, query.groupBy);
    await this.validateFilters(actor, board, query);
    return this.withFilters(actor, board, query.quickFilterId,
      async (client, filtered, rule) => {
        if (sprintId) await this.requireSprint(actor, board, sprintId, client, query.view === 'board');
        return this.readCards(actor, board, query, client, filtered, rule);
      }, signal, !!sprintId, boardPresentationQueries(board, query.view));
  }

  async agileCards(actor: Actor, board: BoardDetails, page: PageInput, selection: AgileSelection, signal?: AbortSignal) {
    return this.withFilters(actor, board, undefined, async (client, filtered) => {
      const {sprintId,epicId} = selection;
      if (sprintId && !(await this.sprints.visibleIds(actor, board, client as PoolClient, undefined, sprintId)).length)
        throw new ApiError(404, 'NOT_FOUND', 'Sprint not found on this board');
      if (epicId && epicId !== 'none') {
        const matches = board.filterId ? await this.config.matchedRows(actor,board,client as PoolClient,[epicId]) : undefined;
        const visible = this.source(actor, board, {}, matches, false);
        const exists = await client.query(
          `${visible.withRows} SELECT FROM ${visible.issueRows} i JOIN issue_types t ON t.id=i.type_id
            WHERE t.epic AND i.id=$${visible.values.push(epicId)}`,
          visible.values,
        );
        if (!exists.rowCount) throw new ApiError(404, 'NOT_FOUND', 'Epic not found on this board');
      }
      return this.agileCardPage(actor,board,page,selection,client,filtered,board);
    }, signal, true, [], selection.jql);
  }

  async agileEpicCards(actor: Actor, projectId: string | undefined, page: PageInput, epicId: string, jql?: string, signal?: AbortSignal) {
    const scope = {id:null,projectId};
    const read = (client: IssueConnection, filtered?: BindRows) =>
      this.agileCardPage(actor,scope,page,{epicId,jql},client,filtered);
    if (jql) return this.queries.boardFilterSnapshot(actor,projectId ?? null,[jql],read,signal);
    return this.db.transaction(async ({client}) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      return read(client);
    });
  }

  private async agileCardPage(actor: Actor, scope: CardScope, page: PageInput, selection: AgileSelection,
    client: IssueConnection, filtered?: BindRows, board?: BoardDetails) {
    const {backlog,sprintId,epicId} = selection;
    const source = this.source(actor, scope, {epicId}, filtered, false);
    const {values,projectId,issueRows,withRows,epicFilter} = source;
    const bind = (value: unknown) => '$' + values.push(value);
    const includeEpics = board?.kind === 'kanban' && !backlog && !sprintId && !epicId;
    const types = (filter: string) => `ARRAY(SELECT id FROM issue_types WHERE ${filter}${projectId ? ' AND project_id='+projectId : ''})`;
    const subtasks = types('subtask');
    const selected = [
      'i.board_rank IS NOT NULL',
      includeEpics ? 'true' : `array_position(${types('epic')},i.type_id) IS NULL`,
      `(array_position(${subtasks},i.type_id) IS NULL OR EXISTS (${parentInProject} OFFSET 0))`,
      epicFilter ?? 'true',
    ];
    if (sprintId) {
      selected.push(`i.id=ANY(ARRAY(SELECT issue_id FROM board_sprint_history h
        WHERE h.sprint_id=${bind(sprintId)} AND ${retainedSprintMembership}))`);
    } else if (backlog && board?.kind === 'scrum') {
      selected.push(`i.board_sprint_id IS NULL OR i.board_sprint_id=ANY(${deletedSprints})`,
        `i.status_id<>ALL(ARRAY(SELECT id FROM issue_statuses WHERE category='done'${projectId ? ' AND project_id='+projectId : ''}))`,
        `array_position(${subtasks},i.type_id) IS NULL`);
    } else if (board && !epicId) {
      const mapped = board.columns.filter(column => !backlog || column.backlog).flatMap(column => column.statusIds);
      selected.push(`array_position(${bind(mapped)}::uuid[],i.status_id) IS NOT NULL`);
    }
    const sourcePage = {
      with: withRows + ' ',
      sql: `SELECT i.id,i.board_rank AS rank FROM ${issueRows} i ${epicFilter ? epicJoins : ''}
            WHERE ${selected.map(value => '(' + value + ')').join(' AND ')}`,
      values,
      cursorContext: JSON.stringify(['agile.issues',scope.id,scope.projectId,board?.version,backlog,sprintId,epicId,selection.jql]),
    };
    const projectOrder = {keys:[],id:{column:'rank',nonNull:true}} as const;
    const order = projectId ? projectOrder : {keys:[{column:'rank'}],id:{column:'id'}} as const;
    const fullPage = () => queryPage<{id:string;rank:string}>(this.db,sourcePage,page,order,client);
    let cards: Awaited<ReturnType<typeof fullPage>>;
    if (projectId && !sprintId && !epicId) {
      // Probe a bounded prefix of the ordered index before joining visibility and
      // query predicates. A sparse match falls back to the same full keyset page.
      // The enclosing snapshot is a transaction. Stale row estimates can make
      // PostgreSQL scan and sort a wide range instead of stopping at 513.
      await client.query('SET LOCAL enable_sort=off');
      const probe = await queryPage<{id:string;rank:string}>(this.db,{
        sql:`SELECT id,board_rank AS rank FROM issues
             WHERE project_id=$1 AND deleted_at IS NULL AND archived_at IS NULL AND board_rank IS NOT NULL`,
        values:[scope.projectId],
        cursorContext:sourcePage.cursorContext,
      },{limit:512,cursor:page.cursor},projectOrder,client);
      await client.query('SET LOCAL enable_sort=DEFAULT');
      const found = await queryPage<{id:string;rank:string}>(this.db,{
        ...sourcePage,
        sql:sourcePage.sql + ' AND i.id=ANY($' + (values.length+1) + '::uuid[])',
        values:[...values,probe.items.map(({id}) => id)],
      },{...page,count:false},order,client);
      cards = found.nextCursor || !probe.nextCursor ? found : await fullPage();
    } else {
      cards = await fullPage();
    }
    // Count the full visibility-filtered selection, never the bounded index probe.
    if (page.count && cards.total === undefined) {
      cards.total = (await client.query<{total:number}>(sourcePage.with +
        `SELECT count(*)::int AS total FROM (${sourcePage.sql}) matched`,values)).rows[0]!.total;
    }
    return {...cards, items: await this.agileCardsById(actor, scope, cards.items.map(({id}) => id), includeEpics, client)};
  }

  async agileIssue(actor: Actor, projectId: string, issueId: string) {
    return this.db.transaction(async ({client}) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const [issue] = await this.agileCardsById(actor,{id:null,projectId},[issueId],true,client,false);
      if (!issue) throw new ApiError(404, 'NOT_FOUND', 'Issue not found');
      if (!await this.access.can(actor,'board.view',{projectId},client,'read')) {
        issue.sprintId = null;
        issue.closedSprintIds = [];
      }
      return issue;
    });
  }

  private async agileCardsById(actor: Actor, board: CardScope, ids: string[], includeEpics: boolean, client: IssueConnection, requireVisibleParent = true) {
    if (!ids.length) return [];
    const source = this.source(actor, board);
    const idList = '$' + source.values.push(ids);
    const {rows} = await client.query<AgileCard>(
      this.cardSource(source, `i.id=ANY(${idList}::uuid[])`, undefined, false, includeEpics, requireVisibleParent), source.values,
    );
    const {rows: history} = await client.query<{id:string; sprints:string[]}>(
      `SELECT h.issue_id AS id,array_agg(DISTINCT s.id ORDER BY s.id) AS sprints
       FROM board_sprint_history h JOIN board_sprints s ON s.id=h.sprint_id
       WHERE h.issue_id=ANY($1::uuid[]) AND s.status='completed' AND s.deleted_at IS NULL
         AND ${retainedSprintMembership} GROUP BY h.issue_id`, [ids],
    );
    const closed = new Map(history.map(({id,sprints}) => [id,sprints]));
    const items = new Map(rows.map(row => [row.id, {...row, updatedAt: new Date(row.updatedAt).toISOString(), closedSprintIds: closed.get(row.id) ?? []}]));
    return ids.flatMap(id => items.has(id) ? [items.get(id)!] : []);
  }

  private boardCandidates(actor: Actor, board: BoardWithLanes<BoardDetails>, query: BoardCardsQuery, filtered?: BindRows, rule?: BoardRulePredicate, forLanes = false) {
    const {view, columnId, sprintId, laneId} = query;
    const source = this.source(actor, board, query, filtered);
    const {values, projectId, boardId, filter, issueRows, epicFilter} = source;
    const bind = (value: unknown) => '$' + values.push(value);
    const backlog = view === 'backlog';
    const scrum = board.kind === 'scrum';
    const columns = board.columns.filter((column) =>
      (scrum || column.backlog === backlog) && (!columnId || column.id === columnId));
    const statuses = columns.flatMap(({statusIds}) => statusIds);
    const byVersion = !!query.versionId && query.versionId !== 'none';
    const laneAncestors = !!laneId && needsLaneAncestors(board.swimlanes);
    const lane = laneCandidatePredicate(board, laneId, bind, rule);
    const rankEligible = !forLanes && !board.filterId && !scrum && !backlog && !filtered && !epicFilter && !byVersion && !laneAncestors;
    // A single status can use the project/status rank index. Whole-board pages
    // with all statuses mapped can stream the project rank index.
    const singleStatus = rankEligible && statuses.length === 1 ? statuses[0] : undefined;
    const projectBacklog = scrum && backlog && !sprintId && !board.filterId && !filtered && !epicFilter && filter === 'true'
      && !laneAncestors && !forLanes;
    const streamByRank = (rankEligible && (!!singleStatus || !columnId && filter === 'true'
      && !board.unmappedStatuses.length && board.columns.every((column) => !column.backlog))) ||
      (scrum && backlog && !sprintId && !!board.filterId && !epicFilter) || projectBacklog;
    const columnStatus = singleStatus ? bind(singleStatus) : undefined;
    const columnRanks = !!(columnStatus && projectId);
    let statusFilter = 'true';
    if (scrum && backlog) {
      if (!sprintId) statusFilter = `i.status_id=ANY(ARRAY(
        SELECT id FROM issue_statuses WHERE ${projectId ? 'project_id=' + projectId + ' AND ' : ''}category<>'done'
      ))`;
    } else if (columnStatus) {
      // Keep status in the planner's ordering so it can stream the composite
      // index even when stale statistics favor scanning all project ranks.
      statusFilter = columnRanks ? `i.status_id>=${columnStatus} AND i.status_id<=${columnStatus}`
        : 'i.status_id=' + columnStatus;
    } else {
      const statusIds = `ARRAY(
        SELECT status_id FROM board_column_statuses
        WHERE board_id=${boardId} AND column_id=ANY(${bind(columns.map(({id}) => id))}::uuid[])
      )`;
      // All statuses are normally covered on this path. An index scan by status
      // would visit and sort the entire project when statistics underestimate it.
      statusFilter = streamByRank ? `array_position(${statusIds},i.status_id) IS NOT NULL`
        : `i.status_id=ANY(${statusIds})`;
    }
    const categoryJoin = board.categoryGrouping && (forLanes || laneId) && projectId
      ? `LEFT JOIN (${board.categoryGrouping(projectId)}) board_category ON board_category.issue_id=i.id` : '';
    const categoryFields = categoryJoin && forLanes ? ',board_category.category_id,board_category.name AS category_name' : '';
    const candidates = `SELECT i.id,i.type_id,i.project_id,i.status_id,i.parent_id,i.board_rank,i.assignee_id,i.priority_id${categoryFields}
      FROM ${issueRows} i ${source.textJoin} ${categoryJoin}`;
    const probeMembership = !!singleStatus || byVersion;
    const kanbanFilter = !backlog ? this.kanbanReleaseVisibility(board, source, columnId, probeMembership) : 'true';
    const subFilter = !backlog ? this.kanbanSubFilter(board, source, rule) : 'true';
    const ageFilter = !scrum && !backlog ? this.oldDoneVisibility(board, source) : 'true';
    const matches = `(${filter}) AND ${statusFilter} AND (${kanbanFilter}) AND (${subFilter}) AND ${ageFilter}
      AND (${laneAncestors ? 'true' : lane})`;
    let selection = `${candidates} WHERE ${matches}`;
    if (scrum && backlog) {
      selection += sprintId ? ' AND i.board_sprint_id=' + bind(sprintId) : ' AND ' + unscheduled;
    } else if (scrum) {
      selection += sprintId ? ' AND ' + openSprintIssues(bind(sprintId)) : ` AND i.id=ANY(ARRAY(
        SELECT h.issue_id FROM board_sprint_history h JOIN board_sprints s ON s.id=h.sprint_id
        WHERE s.status='active' AND s.deleted_at IS NULL AND h.left_at IS NULL
      ))`;
    }
    return {source, selection, streamByRank, backlog, projectBacklog, columnRanks, laneAncestors, laneAfterJoin: laneAncestors ? lane : 'true'};
  }

  private async readCards(
    actor: Actor, board: BoardWithLanes<BoardDetails>, query: BoardCardsQuery, client: IssueConnection, filtered?: BoardFilterRows, rule?: BoardRulePredicate,
  ) {
    const candidates = board.filterId ? await filtered?.textCandidateIds?.() : undefined;
    const pageRows: BindRows | undefined = candidates && filtered
      ? bind => filtered.matchingIds(bind,candidates) : filtered;
    const {source, selection, streamByRank, backlog, projectBacklog, columnRanks, laneAncestors, laneAfterJoin} =
      this.boardCandidates(actor, board, query, pageRows, rule);
    const {view, columnId, sprintId, limit: _limit, cursor: _cursor, ...filters} = query;
    const cursorContext = query.laneId ? JSON.stringify(['board-lane-cards', board.id, board.version, board.swimlanes, {
      ...query, cursor: undefined, limit: undefined,
    }]) : JSON.stringify(['board-cards', actor.id, board.id, board.version, view, columnId, sprintId, filters]);
    const result = await this.cardPage(source, selection, backlog, query, client, streamByRank && !candidates, projectBacklog, columnRanks,
      laneAfterJoin, laneAncestors, cursorContext);
    if (backlog) await this.withSubtasks(actor, board, result.items, client, filtered, false);
    await this.presentTime(actor, result.items, client);
    await presentBoardEstimates(client, this.access, actor, board.presentation?.estimation, result.items);
    await presentBoardCards(this.access, this.queries, actor, client, board, result.items, query.view);
    await presentColumnAge(client, board.id, result.items);
    await decorateBoardLanes(client, board, result.items, query.view, visibleIssues(this.access, actor), rule);
    return result;
  }

  async lanes(actor: Actor, details: BoardDetails, query: BoardFilters & PageInput, signal?: AbortSignal): Promise<Page<BoardLane>> {
    const {limit, cursor, ...filters} = query;
    const board = this.groupedBoard(details, filters.groupBy);
    await this.validateFilters(actor, board, filters);
    const {sprintId} = filters;
    const fixed = fixedLanes(board);
    return this.withFilters(actor, board, filters.quickFilterId, async (client, filtered, rule) => {
      if (sprintId) await this.requireSprint(actor, board, sprintId, client, true);
      const page = {limit, cursor};
      if (fixed) return queryFixedLanes(this.db, board, fixed, page, client);
      const {source, selection} = this.boardCandidates(actor, board, {...filters, limit, view: 'board'}, filtered, rule, true);
      const withCandidates = `${source.withRows}, candidates AS NOT MATERIALIZED (${selection})`;
      const joinAncestors = needsLaneAncestors(board.swimlanes) || !!source.epicFilter;
      const parentVisible = joinAncestors ? 'parent.id IS NOT NULL' : `EXISTS (${parentInProject} OFFSET 0)`;
      const fromCandidates = `FROM candidates i JOIN issue_types t ON t.id=i.type_id
        ${joinAncestors ? epicJoins : ''}
        WHERE NOT t.epic AND (NOT t.subtask OR ${parentVisible}) AND (${source.epicFilter ?? 'true'})`;
      return queryDynamicLanes(this.db, board, withCandidates, fromCandidates, source.values, page, client, JSON.stringify(filters));
    }, signal, !!sprintId, fixed ? [] : boardPresentationQueries(board, 'board', true));
  }

  async changedCards(actor: Actor, record: BoardRecord, issueId: string, filters: BoardFilters, signal?: AbortSignal) {
    const board = this.groupedBoard(record, filters.groupBy);
    await this.validateFilters(actor, board, filters);
    return this.withFilters(actor, board, filters.quickFilterId,
      async (client, filtered, rule) => {
        if (filters.sprintId) await this.requireSprint(actor, board, filters.sprintId, client, true);
        return this.readChangedCards(actor, board, issueId, filters, client, filtered, rule);
      }, signal, !!filters.sprintId, boardPresentationQueries(board, 'board'));
  }

  private async readChangedCards(
    actor: Actor, board: BoardWithLanes, issueId: string, filters: BoardFilters, client: IssueConnection, filtered?: BindRows,
    rule?: BoardRulePredicate,
  ) {
    const source = this.source(actor, board, filters, filtered);
    const {withVisible, values, boardId, filter, epicFilter} = source;
    const issue = '$' + values.push(issueId);
    const placement = board.kind === 'scrum'
      ? filters.sprintId ? `(${effectiveSprint})=$${values.push(filters.sprintId)}`
        : `(${effectiveSprint}) IN (SELECT id FROM board_sprints WHERE status='active' AND deleted_at IS NULL)`
      : 'EXISTS (SELECT 1 FROM board_columns WHERE id=m.column_id AND NOT backlog)';
    const hideReleased = board.presentation?.hideReleased;
    const release = board.kind !== 'kanban' || hideReleased === false ? 'true' :
      hideReleased === true ? kanbanPendingIssue :
      `(m.column_id IS DISTINCT FROM (
        SELECT id FROM board_columns WHERE board_id=${boardId} AND NOT backlog ORDER BY position DESC LIMIT 1
      ) OR ${kanbanPendingIssue})`;
    const subFilter = this.kanbanSubFilter(board, source, rule);
    const {rows} = await client.query<BoardIssue>(
      this.cardSource(source, `(i.id=${issue} OR t.subtask)
        AND m.column_id IS NOT NULL AND (${placement}) AND (${filter}) AND (${epicFilter ?? 'true'})
        AND (${release}) AND (${subFilter})
        AND (${board.kind !== 'scrum' ? this.oldDoneVisibility(board, source) : 'true'})`,
      `(SELECT visible_card.* FROM (
          SELECT id,project_id,status_id,board_rank FROM issues WHERE id=${issue}
          UNION ALL
          SELECT id,project_id,status_id,board_rank FROM issues
          WHERE parent_id=${issue} AND deleted_at IS NULL AND id<>${issue}
        ) matching JOIN LATERAL (
          SELECT * FROM ${source.issueRows} candidate
          WHERE candidate.id=matching.id AND candidate.project_id=matching.project_id
            AND candidate.status_id=matching.status_id AND candidate.board_rank=matching.board_rank LIMIT 1
        ) visible_card ON true)`, true),
      values,
    );
    if (!rows.length && !(await client.query(
      `${withVisible} SELECT 1 FROM visible WHERE id=$${source.scopeValues.length + 1}`,
      [...source.scopeValues, issueId],
    )).rowCount) throw new ApiError(404, 'NOT_FOUND', 'Issue not found');
    await this.presentTime(actor, rows, client);
    await presentBoardEstimates(client, this.access, actor, board.presentation?.estimation, rows);
    await presentBoardCards(this.access, this.queries, actor, client, board, rows, 'board');
    await presentColumnAge(client, board.id, rows);
    await decorateBoardLanes(client, board, rows, 'board', visibleIssues(this.access, actor), rule);
    return {items: rows};
  }

  private async presentTime(actor: Actor, items: BoardIssue[], client: IssueConnection) {
    const cards = items.flatMap(item => [item, ...(item.subtasks ?? [])]);
    const {readWorklogFields} = await import('../worklog');
    const values = await readWorklogFields(client, this.access, actor, cards.map(({id}) => id));
    for (const card of cards) {
      const timeTracking = values.get(card.id);
      if (timeTracking) card.timeTracking = timeTracking;
    }
  }

  async withSubtasks(
    actor: Actor, board: BoardRecord, items: BoardIssue[], client: IssueConnection, filtered?: BindRows, presentAge = true,
  ) {
    const byId = new Map(items.filter(({parentId}) => !parentId).map((item) => [item.id, item]));
    if (!byId.size) return items;
    // Most cards have no subtasks; the visible card query below costs several milliseconds to plan.
    if (!(await client.query('SELECT FROM issues WHERE parent_id=ANY($1::uuid[]) AND deleted_at IS NULL LIMIT 1',
      [[...byId.keys()]])).rowCount) return items;
    const match = filtered ?? (board.filterId ? await this.config.matchedRows(actor, board, client as PoolClient) : undefined);
    const source = this.source(actor, board, {}, match);
    const parents = '$' + source.values.push([...byId.keys()]);
    // Probe the selected parents before the presentation joins. With stale
    // statistics a membership filter on the full project can scan its heap.
    const children = `i.id=ANY(ARRAY(
      SELECT child.id FROM unnest(${parents}::uuid[]) selected(id)
      CROSS JOIN LATERAL (
        SELECT id FROM issues WHERE parent_id=selected.id AND parent_id IS NOT NULL
          AND deleted_at IS NULL AND archived_at IS NULL OFFSET 0
      ) child
    ))`;
    const {rows} = await client.query<BoardIssue>(
      this.cardSource(source, 't.subtask AND ' + children) + ' ORDER BY rank', source.values,
    );
    if (presentAge) await presentColumnAge(client, board.id, rows);
    for (const child of rows) {
      const parent = byId.get(child.parentId!)!;
      (parent.subtasks ??= []).push(child);
    }
    return items;
  }

  async overview(actor: Actor, board: BoardDetails, filters: BoardFilters, signal?: AbortSignal) {
    await this.validateFilters(actor, this.groupedBoard(board, filters.groupBy), filters);
    return this.withFilters(actor, board, filters.quickFilterId,
      async (client, filtered, rule) => {
        if (filters.sprintId) await this.requireSprint(actor, board, filters.sprintId, client, true);
        return this.readOverview(actor, board, filters, client, filtered, rule);
      }, signal, board.kind === 'scrum' || !!filters.sprintId, boardPresentationQueries(board, 'board', true));
  }

  private async readOverview(
    actor: Actor, board: BoardDetails, filters: BoardFilters, client: IssueConnection, filtered?: BoardFilterRows,
    rule?: BoardRulePredicate,
  ): Promise<BoardOverview> {
    const {rows: ownActive} = board.kind === 'scrum' ? await client.query<{id: string}>(
      "SELECT id FROM board_sprints WHERE board_id=$1 AND status='active' AND deleted_at IS NULL ORDER BY created_at,id", [board.id],
    ) : {rows: []};
    // The counters read the status, sprint, estimate, type and parent of every visible card: from the compact
    // rows when no quick filter, board sub-filter, done-age limit or original estimate needs another issue column.
    // An assignee filter keeps the issue source, as before the counters: it reads through the assignee index.
    const compact = !filters.text && !filters.label && !filters.recent && !filters.mine && !filters.assigneeId &&
      !filters.versionId && !filters.epicId && !(board.kind === 'kanban' && board.presentation?.kanbanSubFilter) &&
      board.hideDoneAfterDays == null && board.presentation?.estimation?.mode !== 'originalEstimate';
    const source = this.source(actor, board, filters, filtered, true, compact);
    const {withRows, issueRows, boardId, values, filter, epicFilter} = source;
    const isScrum = board.kind === 'scrum';
    const sprint = isScrum ? 'sp.id' : 'NULL::uuid';
    const isBacklog = isScrum
      ? "NOT t.subtask AND ((sp.id IS NULL AND st.category<>'done') OR sp.status IN ('planned','active'))"
      : 'NOT t.subtask AND c.backlog';
    // An all-status board visits most of the project. A scalar-array condition
    // can drive a more expensive status index scan before aggregation.
    const placement = isScrum || !board.unmappedStatuses.length ? 'true'
      : `i.status_id=ANY(ARRAY(SELECT status_id FROM board_column_statuses WHERE board_id=${boardId}))`;
    const release = this.kanbanReleaseVisibility(board, source);
    const subFilter = this.kanbanSubFilter(board, source, rule);
    const boardOnly = release === 'true' ? subFilter : subFilter === 'true' ? release : `(${release}) AND (${subFilter})`;
    const kanbanFilter = boardOnly !== 'true' && board.columns.some(({backlog}) => backlog)
      ? `((${boardOnly}) OR i.status_id=ANY(ARRAY(
        SELECT m.status_id FROM board_column_statuses m JOIN board_columns c ON c.id=m.column_id
        WHERE m.board_id=${boardId} AND c.backlog)))` : boardOnly;
    const ageFilter = isScrum ? 'true' : this.oldDoneVisibility(board, source);
    const matchesFilters = `i.matches_filters AND (${epicFilter ?? 'true'})`;
    // Resolve only distinct ancestors of candidates. A correlated visibility
    // check per card makes the estimated cost trigger JIT on large boards.
    const ancestors = (children: string) => `
      SELECT v.id,v.parent_id,v.board_sprint_id,k.epic FROM visible v
      JOIN issue_types k ON k.id=v.type_id
      WHERE v.id=ANY(ARRAY(SELECT DISTINCT parent_id FROM ${children} WHERE parent_id IS NOT NULL))`;
    const scope = filters.sprintId ? openSprintIssues('$' + values.push(filters.sprintId)) : placement;
    const configuredEstimate = board.presentation?.estimation?.mode !== undefined && board.presentation.estimation.mode !== 'storyPoints';
    const estimation = configuredEstimate ? boardEstimateSql(board.presentation?.estimation,
      this.access.accessibleProjects(actor, 'issue.view', 'read'), value => '$' + values.push(value)) : undefined;
    const countFrom = (relation: string, match = scope) => `SELECT i.id,i.project_id,i.status_id,i.type_id,i.parent_id,
      i.board_sprint_id,i.story_points,${estimation?.expression ?? 'NULL::numeric'} AS estimate,(${filter}) AS matches_filters
      FROM ${relation} i ${source.textJoin} ${estimation?.joins ?? ''} WHERE ${match} AND ${kanbanFilter} AND ${ageFilter}`;
    const bind = (value:unknown) => '$' + values.push(value);
    const summary = !configuredEstimate && isScrum && !filters.sprintId && !filters.text && !filters.recent && !filters.versionId && !epicFilter &&
        backfillReady(boardIssueCountsBackfill) && backfillReady(overviewSubtaskProjectBackfill)
      ? await (filtered
        ? filtered.summarize?.(bind, filters)
        : this.queries.projectBoardCounts(client, actor, board.projectId, bind, filters))
      : undefined;
    const visibleSet = (ids: string, useCompact: boolean, pointLookups = false) => {
      const {sql, values: params} = visibleIssueSet(this.access, actor, ids, useCompact, board.filterId ? undefined : board.projectId, pointLookups);
      const names = params.map(bind);
      return sql.replace(/\$(\d+)/g, (_, index: string) => names[Number(index) - 1]!);
    };
    const smallProject = isScrum && compact && !filtered && !summary && !board.filterId && board.projectId
      ? await smallOverviewProject(client,board.projectId) : undefined;
    if (smallProject) source.withRows += ', overview_project_ids AS MATERIALIZED (SELECT unnest(' + bind(smallProject) + '::uuid[]) AS id)';
    const counts = countFrom(smallProject
      ? '(' + visibleSet('ARRAY(SELECT id FROM overview_project_ids)',true,true) + ')' : issueRows);
    let subtasks: SubtaskOverview | undefined;
    if (isScrum && !epicFilter) {
      const childIds = 'ARRAY(SELECT issue_id FROM active_subtask_ids)';
      const child = !filtered ? visibleSet(childIds, compact, true)
        : summary ? filtered.matchingIds(bind, childIds, compact) : undefined;
      subtasks = {
        history: summary
          ? overviewSubtaskHistory(`SELECT unnest(${bind(summary.projectIds)}::uuid[]) AS id`)
          : activeSubtaskHistory,
        children: child && countFrom('(' + child + ')'),
        // The parent set is already bounded by the active children. A bitmap
        // heap scan can recheck unrelated rows even on a small set of IDs.
        parent: visibleSet('ARRAY(SELECT parent_id FROM subtask_children WHERE parent_id IS NOT NULL)', true, true),
      };
    }
    // During counter recovery, a parallel scan can touch the project's heap
    // pages in several workers while the active-subtask lookups stay small.
    if (isScrum && source.projectId && !summary && !filtered && !smallProject && !filters.sprintId)
      await client.query('SET LOCAL max_parallel_workers_per_gather=0');
    const {rows} = !epicFilter
      ? subtasks ? await scrumCounts(source, counts, client, subtasks, summary?.sql) : await columnCounts(source, counts, client)
      : await client.query<CountRow>(
      `${withRows}, candidates AS MATERIALIZED (${counts}), parents AS MATERIALIZED (${ancestors('candidates')})
       ${epicFilter ? `, grandparents AS MATERIALIZED (${ancestors('parents')})` : ''}
       SELECT m.column_id AS "columnId",${sprint} AS "sprintId",coalesce((${isBacklog}),false) AS backlog,
          ${isScrum ? "coalesce(sp.status='active',false)" : "false"} AS active,
          count(*) FILTER (WHERE ${matchesFilters})::integer AS count,
          least(coalesce(sum(i.story_points::numeric) FILTER (WHERE ${matchesFilters}),0),${Number.MAX_VALUE}::numeric)
            ::double precision AS points,
          greatest(-${Number.MAX_VALUE}::numeric,least(${Number.MAX_VALUE}::numeric,
            coalesce(sum(i.estimate::numeric) FILTER (WHERE ${matchesFilters}),0)))::double precision AS estimate,
          count(*)::integer AS "wipCount"
       FROM candidates i JOIN issue_statuses st ON st.id=i.status_id
       JOIN issue_types t ON t.id=i.type_id AND NOT t.epic
       LEFT JOIN board_column_statuses m ON m.board_id=${boardId} AND m.status_id=i.status_id
       LEFT JOIN board_columns c ON c.id=m.column_id
       LEFT JOIN parents parent ON parent.id=i.parent_id
       ${epicFilter ? 'LEFT JOIN grandparents grandparent ON grandparent.id=parent.parent_id AND NOT parent.epic' : ''}
       ${isScrum ? `LEFT JOIN board_sprints sp ON sp.id=(${effectiveSprint}) AND sp.deleted_at IS NULL` : ''}
       WHERE (NOT t.subtask OR parent.id IS NOT NULL)
         ${isScrum ? '' : 'AND c.id IS NOT NULL'}
       GROUP BY 1,2,3,4`,
      values,
    );

    const backlog = new Map<string | null, {sprintId: string | null; count: number; points: number; estimate: number}>();
    const onBoard = new Map<string, CountRow>();
    const boardColumns = board.columns.filter(({backlog}) => !backlog);
    const boardColumnIds = new Set(boardColumns.map(({id}) => id));
    const activeSprintIds = new Set(ownActive.map(({id}) => id));
    for (const row of rows) {
      if (row.active && row.sprintId && row.backlog) activeSprintIds.add(row.sprintId);
      if (row.backlog) {
        const total = backlog.get(row.sprintId) ?? {sprintId: row.sprintId, count: 0, points: 0, estimate: 0};
        total.count += row.count;
        total.points = Math.min(total.points + row.points, Number.MAX_VALUE);
        total.estimate = Math.max(-Number.MAX_VALUE, Math.min(Number.MAX_VALUE, total.estimate + row.estimate));
        backlog.set(row.sprintId, total);
      }
      if (row.columnId && boardColumnIds.has(row.columnId) && (!isScrum || row.active && (!filters.sprintId || row.sprintId === filters.sprintId))) {
        const existing = onBoard.get(row.columnId);
        if (existing) {
          existing.count += row.count;
          existing.points = Math.min(existing.points + row.points, Number.MAX_VALUE);
          existing.estimate = Math.max(-Number.MAX_VALUE, Math.min(Number.MAX_VALUE, existing.estimate + row.estimate));
          existing.wipCount += row.wipCount;
        } else onBoard.set(row.columnId, {...row});
      }
    }
    return {
      activeSprintId: filters.sprintId ?? activeSprintIds.values().next().value ?? null,
      activeSprintIds: [...activeSprintIds],
      columns: boardColumns.map(({id, wipLimit}) => {
        const {count = 0, points = 0, estimate = 0, wipCount = 0} = onBoard.get(id) ?? {};
        return {columnId: id, count, points, ...(configuredEstimate ? {estimate} : {}), wipCount, overLimit: wipLimit !== null && wipCount > wipLimit};
      }),
      backlog: [...backlog.values()].map(({estimate, ...entry}) => ({...entry, ...(configuredEstimate ? {estimate} : {})})),
    };
  }

  async epics(actor: Actor, board: BoardRecord, page: PageInput) {
    const read = async (client: IssueConnection, filtered?: BoardFilterRows) => {
      const visibility = visibleIssues(this.access, actor);
      const values: unknown[] = filtered ? [] : [...visibility.values, board.projectId];
      const visible = filtered?.(value => '$' + values.push(value))
        ?? `SELECT * FROM (${visibility.sql}) v WHERE v.project_id=$${values.length}`;
      const epicProject = filtered ? '' : ` AND project_id=$${values.length}`;
      const result = await queryPage<BoardEpic>(this.db, {
        sql: `SELECT e.id,p.key || '-' || e.number AS key,e.title,0 AS total,0 AS done,
            e.epic_name AS "epicName", e.epic_color AS "epicColor", e.epic_status AS "epicStatus"
          FROM (${visible}) e JOIN projects p ON p.id=e.project_id
          WHERE e.type_id=ANY(ARRAY(SELECT id FROM issue_types WHERE epic${epicProject}))`,
        values,
      }, page, {keys: [{column: 'key'}], id: {column: 'id'}}, client);
      if (!result.items.length) return result;

      const items = result.items.map(({epicName, epicColor, epicStatus, ...epic}) => ({
        ...epic, ...(epicName && {epicName}), ...(epicColor && {epicColor}), ...(epicStatus && {epicStatus}),
      }));
      const epics = new Map(items.map(epic => [epic.id, epic]));
      const {rows} = await client.query<Pick<BoardEpic, 'id' | 'total' | 'done'>>(
        `SELECT i.parent_id AS id,count(*)::int AS total,count(*) FILTER (WHERE s.category='done')::int AS done
         FROM (${visible}) i JOIN issue_statuses s ON s.id=i.status_id
         WHERE i.parent_id=ANY($${values.length + 1}::uuid[]) GROUP BY i.parent_id`,
        [...values, [...epics.keys()]],
      );
      for (const counts of rows) Object.assign(epics.get(counts.id)!, counts);
      return {...result, items};
    };
    return board.filterId ? this.withFilters(actor, board, undefined, read) : this.db.transaction(async ({client}) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      return read(client);
    });
  }

  async select(actor: Actor, board: BoardRecord, ids: string[], client: PoolClient, requireMatch = true, present = true) {
    const filtered = board.filterId && requireMatch ? await this.config.matchedRows(actor, board, client, ids) : undefined;
    const source = this.source(actor, board, {}, filtered);
    if (!present) source.language = undefined;
    const {rows} = await client.query<BoardIssue>(
      this.cardSource(source, 'i.id=ANY($' + source.values.push(ids) + '::uuid[])') + ' ORDER BY rank,i.id',
      source.values,
    );
    if (!present) return rows;
    await this.presentTime(actor, rows, client);
    await presentBoardEstimates(client, this.access, actor, board.presentation?.estimation, rows);
    await presentBoardCards(this.access, this.queries, actor, client, board, rows, 'board');
    await presentColumnAge(client, board.id, rows);
    return rows;
  }

  private oldDoneVisibility(board: BoardRecord, source: Source) {
    if (board.hideDoneAfterDays == null) return 'true';
    const age = '$' + source.values.push(board.hideDoneAfterDays);
    return `(i.resolved_at IS NULL OR i.resolved_at >= CURRENT_TIMESTAMP - ${age}::integer * interval '1 day'
      OR i.status_id<>ALL(ARRAY(SELECT m.status_id FROM board_column_statuses m
        JOIN issue_statuses s ON s.id=m.status_id JOIN board_columns c ON c.id=m.column_id
        WHERE m.board_id=${source.boardId} AND NOT c.backlog AND s.category='done')))`;
  }

  private kanbanSubFilter(board: BoardRecord, source: Source, rule?: BoardRulePredicate) {
    const q = board.kind === 'kanban' && board.presentation?.kanbanSubFilter;
    return q ? rule!(q, value => '$' + source.values.push(value)) : 'true';
  }

  private kanbanReleaseVisibility(board: BoardDetails, source: Source, columnId?: string, probeMembership = false) {
    if (board.kind !== 'kanban' || board.presentation?.hideReleased === false) return 'true';
    const hideReleased = board.presentation?.hideReleased === true;
    const last = board.columns.filter(({backlog}) => !backlog).at(-1);
    if (!hideReleased && (!last?.statusIds.length || (columnId && columnId !== last.id))) return 'true';
    const statusIds = hideReleased ? undefined : '$' + source.values.push(last!.statusIds);
    // A composed board may span a sparse set of issues anywhere in the instance.
    // Probe version links only for its final-column candidates.
    if (probeMembership || !source.projectId)
      return statusIds ? `CASE WHEN i.status_id=ANY(${statusIds}::uuid[]) THEN ${kanbanPendingIssue} ELSE true END`
        : kanbanPendingIssue;
    const pending = `i.id NOT IN (
      SELECT m.issue_id FROM release_versions v JOIN release_issue_versions m ON m.version_id=v.id
      WHERE v.project_id=${source.projectId} AND m.field='fixVersions'
      GROUP BY m.issue_id HAVING bool_and(v.released OR v.archived)
    )`;
    return statusIds ? `(i.status_id<>ALL(${statusIds}::uuid[]) OR ${pending})` : pending;
  }

  private async requireSprint(actor: Actor, board: BoardRecord, sprintId: string, client: IssueConnection, active: boolean) {
    if (board.kind !== 'scrum' || !(await this.sprints.visibleIds(actor, board, client as PoolClient, undefined, sprintId)).length)
      throw new ApiError(404, 'NOT_FOUND', 'Sprint not found on this board');
    const {rows: [sprint]} = await client.query<{status: string}>('SELECT status FROM board_sprints WHERE id=$1', [sprintId]);
    if (sprint?.status === 'completed') throw new ApiError(409, 'SPRINT_COMPLETED', 'This sprint has ended');
    if (active && sprint?.status !== 'active') throw new ApiError(409, 'SPRINT_NOT_ACTIVE', 'Select an active sprint');
  }

  private async validateFilters(
    actor: Actor, board: BoardRecord, {assigneeId, epicId: requestedEpic, versionId}: BoardFilters,
  ) {
    if (versionId && versionId !== 'none') {
      const scope = this.access.accessibleProjects(actor, 'project.view', 'read');
      const {rowCount} = await this.db.pool.query(
        board.filterId
          ? `SELECT 1 FROM release_versions WHERE project_id IN (SELECT id FROM (${scope.sql}) board_projects) AND id=$${scope.values.length + 1}`
          : 'SELECT 1 FROM release_versions WHERE project_id=$1 AND id=$2',
        board.filterId ? [...scope.values, versionId] : [board.projectId, versionId],
      );
      if (!rowCount) throw new ApiError(404, 'NOT_FOUND', 'Version not found');
    }
    if (assigneeId && assigneeId !== 'unassigned') {
      const demo = demoMode();
      const {rowCount} = await this.db.pool.query(`SELECT 1 FROM users WHERE id=$1 AND ${registeredPerson('users')}
        ${demo ? 'AND ' + demoPeopleFilter('$2', 'users.id') : ''}`, demo ? [assigneeId,actor.id] : [assigneeId]);
      if (!rowCount) throw new ApiError(404, 'NOT_FOUND', 'Assignee not found');
    }
    if (requestedEpic && requestedEpic !== 'none') {
      const visibility = visibleIssues(this.access, actor);
      const values: unknown[] = [...visibility.values];
      const {rowCount} = await this.db.pool.query(
        `SELECT 1 FROM (${visibility.sql}) i JOIN issue_types t ON t.id=i.type_id AND t.epic
         WHERE i.id=$${values.push(requestedEpic)} ${board.filterId ? '' : 'AND i.project_id=$' + values.push(board.projectId)}`,
        values,
      );
      if (!rowCount) throw new ApiError(404, 'NOT_FOUND', 'Epic not found');
    }
  }
}
