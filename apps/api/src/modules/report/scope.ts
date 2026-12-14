import type { Actor, ReportIssueFilters } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import type { BoardConfig } from '../boards';
import { AccessService, ApiError } from '../../core';
import { visibleIssues } from '../issues';
import type { QueryService, SavedFilters } from '../query';
import { reportProjectPredicate } from './sprints';

type Board = Awaited<ReturnType<BoardConfig['readable']>>;
export type ReportRows = (bind: (value: unknown) => string) => string;

const missing = (subject: string) => new ApiError(404, 'NOT_FOUND', subject + ' not found');

export function baseReportRows(access: AccessService, actor: Actor, projectId: string | null,
  matched?: ReportRows): ReportRows {
  const visible = visibleIssues(access, actor);
  return bind => {
    const scope = matched ? matched(bind) : visible.sql.replace(/\$(\d+)/g,
      (_, index: string) => bind(visible.values[Number(index) - 1]));
    return `SELECT i.* FROM (${scope}) i WHERE ${reportProjectPredicate(access, actor, projectId, bind)}`;
  };
}

export async function aggregateReportRows(client: PoolClient, access: AccessService, actor: Actor,
  projectId: string | null, matched?: ReportRows,
): Promise<{rows: ReportRows; heapOrder: boolean}> {
  if (projectId && !matched) {
    const coverage = access.completeIssueCoverage(actor);
    const {rowCount} = await client.query(
      `SELECT 1 FROM (${coverage.sql}) projects WHERE id=$${coverage.values.length+1}`,
      [...coverage.values,projectId],
    );
    if (rowCount) {
      // The core grant covers the whole project, including every security level,
      // in the same snapshot as the aggregate. Use heap order for wide scans.
      return {heapOrder: true, rows: bind => `SELECT i.* FROM issues i WHERE i.project_id=${bind(projectId)}
        AND i.deleted_at IS NULL AND i.archived_at IS NULL`};
    }
  }
  return {heapOrder: false, rows: baseReportRows(access,actor,projectId,matched)};
}

export async function scopeReportRows(
  client: PoolClient, access: AccessService, config: BoardConfig, search: QueryService, filters: SavedFilters,
  actor: Actor, board: Board, {quickFilterId, epicId, versionId, filterId}: ReportIssueFilters,
): Promise<ReportRows | undefined> {
  if (!quickFilterId?.length && !epicId && !versionId && !filterId)
    return board.filterId ? config.matchedRows(actor, board, client) : undefined;
  const definitions = new Map(board.quickFilters.map(({id, q}) => [id, q]));
  const quick = (quickFilterId ?? []).map(id => {
    const definition = definitions.get(id.toLowerCase());
    if (definition === undefined) throw missing('Quick filter');
    return definition;
  });
  const project = board.filterId ? null : board.projectId;
  const {q, reader} = await config.filterContext(actor, board, client);
  const queries = q === undefined ? quick : [q, ...quick];
  const filter = filterId ? await filters.find(actor, filterId, client) : undefined;
  const publishedProject = filter?.share.kind === 'public' ? filter.share.id : undefined;
  if (filter?.q && !publishedProject) queries.push(filter.q);
  const boardRows = await search.boardFilterRows(client, reader, project, queries);
  // Keep each published filter's project scope when composing it with the board.
  const publishedRows = publishedProject && filter?.q
    ? await search.boardFilterRows(client, {...actor, readProjectId: actor.readProjectId ?? publishedProject},
      publishedProject, [filter.q])
    : undefined;
  if (versionId) {
    const values: unknown[] = [];
    const bind = (value: unknown) => '$' + values.push(value);
    const permitted = reportProjectPredicate(access, actor, project, bind, 'v.project_id');
    const target = bind(versionId);
    const result = await client.query(`
      SELECT 1 FROM release_versions v WHERE ${permitted} AND v.id=${target}`, values);
    if (!result.rowCount) throw missing('Version');
  }
  if (epicId) {
    const values: unknown[] = [];
    const bind = (value: unknown) => '$' + values.push(value);
    const visible = baseReportRows(access, actor, project)(bind);
    const target = bind(epicId);
    const result = await client.query(`
      SELECT 1 FROM (${visible}) i JOIN issue_types t ON t.id=i.type_id
      WHERE t.epic AND i.id=${target}`, values);
    if (!result.rowCount) throw missing('Epic');
  }
  return bind => {
    const source = boardRows(bind);
    const version = versionId && bind(versionId);
    const epic = epicId && bind(epicId);
    const visible = epic && baseReportRows(access, actor, project)(bind);
    const published = publishedRows ? `i.id IN (SELECT id FROM (${publishedRows(bind)}) public_matches)`
      : publishedProject ? `i.project_id=${bind(publishedProject)}` : 'true';
    return `SELECT i.* FROM (${source}) i WHERE ${version
      ? `i.id IN (SELECT issue_id FROM release_issue_versions WHERE version_id=${version} AND field='fixVersions')` : 'true'}
      AND ${published}
      AND ${epic ? `(i.parent_id=${epic} OR i.parent_id IN (SELECT id FROM (${visible}) parent WHERE parent_id=${epic}))` : 'true'}`;
  };
}
