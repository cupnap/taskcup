import type {BoardIssue, BoardLane, BoardSwimlanes} from '@taskcup/shared';
import {ApiError, type Database} from '../../core';
import {queryPage} from '../../core/pagination';
import type {IssueConnection} from '../issues';
import type {BoardRulePredicate} from '../query';
import type {BoardRecord} from './config';
import type {BusinessCategoryGrouping} from './category-grouping';
import {epicId} from './card-source';

type Bind = (value: unknown) => string;
type LaneRow = BoardLane & {position: number};
type PageInput = {limit: number; cursor?: string};
export type BoardWithLanes<T extends BoardRecord = BoardRecord> = T & {categoryGrouping?: BusinessCategoryGrouping};

const grouping = (board: BoardWithLanes) => board.categoryGrouping ? 'category' : board.swimlanes;

const story = "CASE WHEN t.subtask THEN parent.id WHEN EXISTS (SELECT FROM readable child WHERE child.parent_id=i.id AND child.project_id=i.project_id AND child.type_id=ANY(ARRAY(SELECT id FROM issue_types WHERE subtask)) LIMIT 1) THEN i.id END";
const dynamic = {
  assignee: {key: 'i.assignee_id', name: 'lane_name.name', source: 'users lane_name ON lane_name.id=grouped.id'},
  project: {key: 'i.project_id', name: 'lane_name.name', source: 'projects lane_name ON lane_name.id=grouped.id'},
  priority: {key: 'i.priority_id', name: 'lane_name.name', source: 'issue_priorities lane_name ON lane_name.id=grouped.id'},
  epic: {key: epicId, name: 'coalesce(lane_name.epic_name,lane_name.title)', source: 'readable lane_name ON lane_name.id=grouped.id'},
  story: {key: story, name: 'lane_name.title', source: 'readable lane_name ON lane_name.id=grouped.id'},
  subtask: {key: story, name: 'lane_name.title', source: 'readable lane_name ON lane_name.id=grouped.id'},
} satisfies Record<Exclude<BoardSwimlanes, 'none' | 'query'>, {key: string; name: string; source: string}>;

export const needsLaneAncestors = (group: BoardSwimlanes) => group === 'epic' || group === 'story' || group === 'subtask';

export function boardPresentationQueries(board: BoardRecord, view: 'board' | 'backlog', forOverview = false) {
  const settings = board.presentation;
  return [
    ...(view === 'board' && !forOverview && board.swimlanes === 'query' ? settings?.lanes?.map(({q}) => q) ?? [] : []),
    ...(!forOverview && settings?.colors?.mode === 'query' ? settings.colors.rules.map(({q}) => q) : []),
    ...(view === 'board' && board.kind === 'kanban' && settings?.kanbanSubFilter ? [settings.kanbanSubFilter] : []),
  ];
}

const queryLaneId = (index: number) => 'query:' + index;
const missingLane = () => new ApiError(404, 'NOT_FOUND', 'Board swimlane not found');

export function laneCandidatePredicate(
  board: BoardWithLanes, laneId: string | undefined, bind: Bind, rule?: BoardRulePredicate,
) {
  if (!laneId) return 'true';
  const mode = grouping(board);
  if (mode === 'none') {
    if (laneId !== 'all') throw missingLane();
    return 'true';
  }
  if (mode === 'query') {
    const definitions = board.presentation?.lanes ?? [];
    const index = laneId === 'other' ? definitions.length : definitions.findIndex((_, n) => queryLaneId(n) === laneId);
    if (index < 0) throw missingLane();
    const conditions = definitions.slice(0, index + 1).map(({q}, n) =>
      '(' + rule!(q, bind) + ') IS ' + (n === index ? '' : 'NOT ') + 'TRUE');
    return conditions.length ? conditions.join(' AND ') : 'true';
  }
  if (laneId === 'all' || laneId.startsWith('query:')) throw missingLane();
  const key = mode === 'category' ? 'board_category.category_id' : dynamic[mode].key;
  return laneId === 'other' ? '(' + key + ') IS NULL' : '(' + key + ')=' + bind(laneId) + '::uuid';
}

export function fixedLanes(board: BoardWithLanes) {
  const mode = grouping(board);
  if (mode === 'none') return [{id: 'all', name: null}];
  if (mode !== 'query') return;
  return [
    ...(board.presentation?.lanes ?? []).map(({name}, index) => ({id: queryLaneId(index), name})),
    {id: 'other', name: null},
  ];
}

function lanePage(page: Awaited<ReturnType<typeof queryPage<LaneRow>>>) {
  return {...page, items: page.items.map(({id, name}) => ({id, name}))};
}

export function queryFixedLanes(db: Database, board: BoardRecord, items: BoardLane[], page: PageInput, client: IssueConnection) {
  return queryPage<LaneRow>(db, {
    sql: `SELECT id,name,ordinality::int AS position
      FROM unnest($1::text[],$2::text[]) WITH ORDINALITY AS lane(id,name,ordinality)`,
    values: [items.map(({id}) => id), items.map(({name}) => name)],
    cursorContext: 'board-lanes:' + board.id + ':' + board.version + ':' + board.swimlanes,
  }, page, {keys: [{column: 'position'}], id: {column: 'id'}}, client).then(lanePage);
}

export function queryDynamicLanes(
  db: Database, board: BoardWithLanes, withCandidates: string, fromCandidates: string,
  values: unknown[], page: PageInput, client: IssueConnection, scope: string,
) {
  const mode = grouping(board);
  if (mode === 'none' || mode === 'query') throw new Error('Expected dynamic swimlane grouping');
  const sql = mode === 'category' ? `${withCandidates}
    SELECT coalesce(i.category_id::text,'other') AS id,min(i.category_name) AS name,(i.category_id IS NULL)::int AS position
    ${fromCandidates} GROUP BY i.category_id` : `${withCandidates}, grouped AS MATERIALIZED (
      SELECT DISTINCT ${dynamic[mode].key} AS id ${fromCandidates}
    )
    SELECT coalesce(grouped.id::text,'other') AS id,${dynamic[mode].name} AS name,(grouped.id IS NULL)::int AS position
    FROM grouped LEFT JOIN ${dynamic[mode].source}`;
  return queryPage<LaneRow>(db, {
    sql, values,
    cursorContext: 'board-lanes:' + board.id + ':' + board.version + ':' + mode + ':' + scope,
  }, page, {keys: [{column: 'position'}, {column: 'name'}], id: {column: 'id'}}, client).then(lanePage);
}

export async function decorateBoardLanes(
  client: IssueConnection, board: BoardWithLanes, items: BoardIssue[], view: 'board' | 'backlog',
  readable: {sql: string; values: readonly unknown[]}, rule?: BoardRulePredicate,
) {
  if (!items.length) return;
  const cards = items.flatMap(card => [card, ...(card.subtasks ?? [])]);
  const colors = board.presentation?.colors;
  const mode = grouping(board);
  const laneRules = view === 'board' && mode === 'query' ? board.presentation?.lanes ?? [] : [];
  const colorRules = colors?.mode === 'query' ? colors.rules : [];
  const byColorId = colors && 'values' in colors ? new Map(colors.values.map(({id,color}) => [id,color])) : undefined;
  if (view === 'board' && board.categoryGrouping) {
    const {rows} = await client.query<{issue_id: string; category_id: string}>(
      `SELECT issue_id,category_id FROM (${board.categoryGrouping('$1')}) board_category
       WHERE issue_id=ANY($2::uuid[])`, [board.projectId, cards.map(({id}) => id)],
    );
    const categories = new Map(rows.map(({issue_id, category_id}) => [issue_id, category_id]));
    for (const card of cards) card.laneId = categories.get(card.id) ?? 'other';
  } else if (view === 'board' && (mode === 'story' || mode === 'subtask')) {
    const values = [...readable.values, cards.map(({id}) => id)];
    const {rows} = await client.query<{id: string}>(
      `SELECT DISTINCT child.parent_id AS id FROM (${readable.sql}) child
       WHERE child.parent_id=ANY($${values.length}::uuid[])
         AND child.type_id=ANY(ARRAY(SELECT id FROM issue_types WHERE subtask))`, values,
    );
    const parents = new Set(rows.map(({id}) => id));
    for (const card of cards) card.laneId = card.parentId ?? (parents.has(card.id) ? card.id : 'other');
  } else if (view === 'board' && mode !== 'query') {
    for (const card of cards) {
      const key = mode === 'assignee' ? card.assigneeId : mode === 'project' ? card.projectId
        : mode === 'priority' ? card.priorityId : mode === 'epic' ? card.epicId : 'all';
      card.laneId = key ?? 'other';
    }
  } else if (view === 'board' && !laneRules.length) {
    for (const card of cards) card.laneId = 'other';
  }
  if (byColorId) for (const card of cards) {
    const color = byColorId.get((colors?.mode === 'assignee' ? card.assigneeId ?? 'unassigned'
      : colors?.mode === 'type' ? card.typeId : card.priorityId) ?? '');
    if (color) card.color = color;
  }
  if (!laneRules.length && !colorRules.length) return;

  const values: unknown[] = [cards.map(({id}) => id)];
  const bind = (value: unknown) => '$' + values.push(value);
  const match = new Map<string, string>();
  for (const q of new Set([...laneRules, ...colorRules].map(({q}) => q)))
    match.set(q, rule!(q, bind, 'board_card_ids'));
  const columns = [...match.values()].map((sql, index) => '(' + sql + ') IS TRUE AS match_' + index);
  const aliases = new Map([...match.keys()].map((q, index) => [q, 'match_' + index]));
  const choose = (definitions: {q: string}[], value: (index: number) => string, fallback: string) =>
    definitions.length ? 'CASE ' + definitions.map(({q}, index) =>
      'WHEN ' + aliases.get(q) + ' THEN ' + bind(value(index)) + '::text').join(' ') + ' ELSE ' + fallback + ' END' : fallback;
  const laneId = choose(laneRules, queryLaneId, "'other'::text");
  const color = choose(colorRules, index => colorRules[index]!.color, 'NULL::text');
  const {rows} = await client.query<{id: string; laneId: string; color: string | null}>(
    `WITH board_card_ids AS MATERIALIZED (SELECT unnest($1::uuid[]) AS id),
      matches AS MATERIALIZED (
        SELECT i.id,${columns.join(',')}
        FROM board_card_ids picked JOIN LATERAL (SELECT * FROM issues WHERE id=picked.id LIMIT 1) i ON true
      ) SELECT id,${laneId} AS "laneId",${color} AS color FROM matches`, values,
  );
  const byId = new Map(rows.map(row => [row.id, row]));
  for (const card of cards) {
    const style = byId.get(card.id);
    if (laneRules.length && style) card.laneId = style.laneId;
    if (style?.color) card.color = style.color;
  }
}
