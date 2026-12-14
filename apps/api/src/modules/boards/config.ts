import { Inject, Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { defaultProjectName, type Actor, type AddBoardStatus, type Board, type BoardSummary, type CreateBoard, type UpdateBoard } from '@taskcup/shared';
import { AccessService, ApiError, Database, type Transaction } from '../../core';
import { auditContext } from '../../core/audit';
import { requireLiveMutationToken } from '../../core/token-admission';
import { guestDirectoryFilter } from '../../core/guest-access';
import { constantText, localeSql } from '../../core/issue-constant-text';
import { selectablePerson } from '../../core/selectable-people';
import { queryPage } from '../../core/pagination';
import {lockIssueConfiguration, lockProjectIssueConfiguration} from '../../core/issue-configuration';
import type { IssueConnection } from '../issues';
import {validateBoardEstimation} from './board-estimation';
import {validateBoardPresentationFields} from './card-presentation';
import {boardDirectory, type BoardDirectoryFilters} from './directory';
import {businessCategoryGrouping} from './category-grouping';
import { lockStoredQueryFields, possibleStoredFieldReferences, QueryService, readableFilterSharing, registerStoredQueryDependencies, SavedFilters } from '../query';

export {boardDirectory} from './directory';

export type BoardDetails = Board & {projectId: string};
export type BoardRecord = Omit<BoardDetails, 'columns' | 'statuses' | 'unmappedStatuses'>;

const boardFields = `id,project_id AS "projectId",name,kind,swimlanes,version,presentation,hide_done_after_days AS "hideDoneAfterDays",quick_filters AS "quickFilters",
  filter_id AS "filterId",filter_id IS NOT NULL AND NOT EXISTS (
    SELECT FROM query_saved_filters f WHERE f.id=boards.filter_id
  ) AS "filterMissing",jsonb_build_object(
    'kind',CASE WHEN location_user_id IS NULL THEN 'project' ELSE 'user' END,
    'id',coalesce(location_user_id,location_project_id,project_id)
  ) AS location`;
type Composition = Pick<CreateBoard, 'filterId' | 'location' | 'administratorIds' | 'administratorGroupIds'>;
export const boardMissing = () => new ApiError(404, 'NOT_FOUND', 'Board not found');
export const columnMissing = () => new ApiError(404, 'NOT_FOUND', 'Board column not found');

export function requireBoardVersion(board: BoardRecord, version: number) {
  if (board.version !== version)
    throw new ApiError(409, 'BOARD_VERSION_CONFLICT', 'Board settings changed. Reload the board and try again.');
}

@Injectable()
export class BoardConfig {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(QueryService) private readonly queries: QueryService,
    @Inject(SavedFilters) private readonly filters: SavedFilters,
  ) {}

  list(actor: Actor, page: {limit: number; cursor?: string; count?:boolean}, projectId?: string, personal = false,
    filters: BoardDirectoryFilters = {}) {
    return queryPage<BoardSummary>(this.db, this.directory(actor, projectId, personal, true, filters), page,
      {keys: [{column: 'name'}], id: {column: 'id'}});
  }

  directory(actor: Actor, projectId?: string, personal = false, repairMissing = false, filters: BoardDirectoryFilters = {}) {
    return boardDirectory(this.access, actor, projectId, personal, repairMissing, filters);
  }

  async listProject(actor: Actor, projectId: string, page: {limit: number; cursor?: string}) {
    await this.access.requireProject(actor, 'board.view', projectId, undefined, undefined, 'read');
    return this.list(actor, page, projectId);
  }

  async readable(actor: Actor, id: string, client: IssueConnection = this.db.pool, lock = false, repairMissing = false) {
    const board = await this.record(id, client, lock);
    if ((!board.filterId || actor.token?.pluginProjectIds) &&
        !await this.access.can(actor, 'board.view', {projectId: board.projectId}, client, 'read')) throw boardMissing();
    if (board.filterId && !(board.filterMissing && repairMissing && await this.canManage(actor, board, client))) {
      try {
        await this.filters.find(actor, board.filterId, client, lock ? 'share' : false);
      } catch (error) {
        if (error instanceof ApiError && error.getStatus() === 404) throw boardMissing();
        throw error;
      }
    }
    return board;
  }

  async filterContext(actor: Actor, board: BoardRecord, client: IssueConnection) {
    if (!board.filterId) return {q: undefined, reader: actor};
    const {q, share} = await this.filters.find(actor, board.filterId, client);
    const reader: Actor = share.kind === 'public' && share.id ? {...actor, readProjectId: share.id} : actor;
    return {q, reader};
  }

  async matchedRows(actor: Actor, board: BoardRecord, client: PoolClient, ids?: readonly string[]) {
    const {q, reader} = await this.filterContext(actor, board, client);
    return this.queries.boardFilterRows(client, reader, board.filterId ? null : board.projectId, q === undefined ? [] : [q], ids);
  }

  async canManage(actor: Actor, board: BoardRecord, client: IssueConnection) {
    const projectId = board.location?.kind === 'project' ? board.location.id : board.projectId;
    if (actor.guest || actor.anonymous || !await this.access.can(actor, 'board.configure', {}, client)) return false;
    if (await this.access.can(actor, 'board.configureSystem', {}, client) ||
        await this.access.can(actor, 'board.manage', {projectId}, client, 'read')) return true;
    if (actor.token?.pluginInstallationId) return false;
    return !!(await client.query(
      `SELECT 1 FROM board_administrators a WHERE a.board_id=$1 AND (a.user_id=$2 OR EXISTS (
        SELECT 1 FROM permission_effective_group_members m WHERE m.group_id=a.group_id AND m.user_id=$2
      ))`, [board.id, actor.id],
    )).rowCount;
  }

  private async requireManagement(actor: Actor, id: string, client: PoolClient) {
    await this.access.lockPermissionChanges(client, 'shared');
    const board = await this.readable(actor, id, client, true, true);
    await requireLiveMutationToken(client, actor, board.projectId);
    await this.access.lockProjectArchive(client, board.projectId);
    if (await this.access.isProjectArchived(board.projectId, client))
      throw new ApiError(409, 'PROJECT_ARCHIVED', 'Project is archived and read-only');
    if (!await this.canManage(actor, board, client)) throw new ApiError(403, 'FORBIDDEN', 'Permission denied');
    if (actor.sessionId && await this.access.can(actor, 'board.configureSystem', {}, client) &&
        !await this.access.can(actor, 'board.manage', {projectId: board.projectId}, client))
      await this.access.requireAdminVerification(actor, {client});
    const audit = auditContext.getStore();
    if (audit) audit.projectId = board.projectId;
    return board;
  }

  async record(id: string, client: IssueConnection = this.db.pool, lock = false): Promise<BoardRecord> {
    const {rows: [board]} = await client.query<BoardRecord>(
      'SELECT ' + boardFields + ' FROM boards WHERE id=$1' + (lock ? ' FOR UPDATE' : ''), [id],
    );
    if (!board) throw boardMissing();
    return board;
  }

  async publicDetail(actor: Actor, boardId: string, client: IssueConnection = this.db.pool): Promise<Board> {
    const board = await this.detail(actor, boardId, client, true);
    const projectId = await this.access.can(actor, 'board.view', {projectId: board.projectId}, client, 'read')
      ? board.projectId : null;
    const location = board.location?.kind === 'project' &&
      !await this.access.can(actor, 'board.view', {projectId: board.location.id}, client, 'read') ? undefined : board.location;
    return {...board, projectId, location};
  }

  async detail(actor: Actor, boardId: string, client: IssueConnection = this.db.pool, repairMissing = false): Promise<BoardDetails> {
    const record = await this.readable(actor, boardId, client, false, repairMissing);
    const board = await this.layoutRow(actor, record, client);
    return this.detailOf(actor, record, board, await this.canManage(actor, record, client), client);
  }

  private async layoutRow(actor: Actor, record: BoardRecord, client: IssueConnection) {
    const visible = this.access.accessibleProjects(actor, 'board.view', 'read');
    const scope = record.filterId
      ? 's.project_id IN (SELECT id FROM (' + visible.sql + ') board_projects)'
      : 's.project_id=b.project_id';
    const values: unknown[] = record.filterId ? [...visible.values] : [];
    const id = '$' + values.push(record.id);
    const language = localeSql(actor.language);
    const stockName = '$' + values.push(defaultProjectName('board', actor.language));
    const {rows: [board]} = await client.query<Omit<BoardDetails, 'unmappedStatuses'>>(
      `SELECT b.id,b.project_id AS "projectId",CASE WHEN b.stock_name THEN ${stockName} ELSE b.name END AS name,b.kind,b.swimlanes,b.version,b.presentation,b.hide_done_after_days AS "hideDoneAfterDays",b.quick_filters AS "quickFilters",
        (SELECT parallel_sprints FROM board_settings) AS "parallelSprints",
        coalesce((
          SELECT jsonb_agg(jsonb_build_object(
            'id',c.id,'name',CASE WHEN b.kind='business' THEN coalesce(m.status_name,c.name) ELSE ${constantText('c', language, 'name', 'stock')} END,'wipLimit',c.wip_limit,'wipMinimum',c.wip_minimum,'backlog',c.backlog,
            'statusIds',coalesce(m.status_ids,'{}'::uuid[])
          ) ORDER BY c.position)
          FROM board_columns c
          LEFT JOIN localization_stock_constants stock ON stock.kind='status' AND stock.key=c.stock_status_category
          LEFT JOIN LATERAL (
            SELECT array_agg(x.status_id ORDER BY s.position,s.id) AS status_ids,min(${constantText('s', language)}) AS status_name
            FROM board_column_statuses x JOIN issue_statuses s ON s.id=x.status_id
            WHERE x.board_id=c.board_id AND x.column_id=c.id AND ${scope}
          ) m ON true WHERE c.board_id=b.id
        ),'[]'::jsonb) AS columns,
        coalesce((
          SELECT jsonb_agg(jsonb_build_object(
            'id',id,'name',${constantText('s', language)},'position',position,'isDefault',is_default,'category',category,'projectId',s.project_id
          ) ORDER BY position,id) FROM issue_statuses s WHERE ${scope}
        ),'[]'::jsonb) AS statuses FROM boards b WHERE b.id=${id}`,
      values,
    );
    if (!board) throw boardMissing();
    return board;
  }

  private async administratorsOf(boardId: string, client: IssueConnection) {
    const {rows: administrators} = await client.query<NonNullable<Board['administrators']>[number]>(
      `SELECT u.id,u.name,'user' AS kind FROM board_administrators a JOIN users u ON u.id=a.user_id
        WHERE a.board_id=$1 AND ${selectablePerson('u')}
       UNION ALL SELECT g.id,g.name,'group' AS kind FROM board_administrators a
        JOIN permission_groups g ON g.id=a.group_id WHERE a.board_id=$1 ORDER BY name,id`, [boardId],
    );
    return administrators;
  }

  // Columns and statuses of a board that the caller has already read with its access checks.
  async layout(actor: Actor, record: BoardRecord, client: IssueConnection) {
    const {name, columns, statuses} = await this.layoutRow(actor, record, client);
    return {...record, name, columns, statuses};
  }

  private async detailOf(actor: Actor, record: BoardRecord, board: Omit<BoardDetails, 'unmappedStatuses'>, canManage: boolean, client: IssueConnection): Promise<BoardDetails> {
    const administrators = canManage ? await this.administratorsOf(record.id, client) : [];
    const administration = canManage ? {
      administrators,
      administratorIds: administrators.filter(({kind}) => kind === 'user').map(({id}) => id),
      administratorGroupIds: administrators.filter(({kind}) => kind === 'group').map(({id}) => id),
    } : undefined;
    const canCreateStatus = record.kind === 'business' && canManage &&
      await this.access.can(actor, 'workflow.manage', {projectId: record.projectId}, client) &&
      !!(await client.query(
        `SELECT 1 FROM workflow_schemes WHERE project_id=$1 AND shared_scheme_id IS NULL
         AND shared_migration_id IS NULL AND draft IS NULL AND jsonb_array_length(live->'workflows')=1`,
        [record.projectId],
      )).rowCount;
    const {columns, statuses} = board;
    const mapped = new Set(columns.flatMap(({statusIds}) => statusIds));
    const business = record.kind === 'business' ? {
      canCreateStatus, ...(!record.filterId && businessCategoryGrouping() && {businessCategoryGrouping: true as const}),
    } : undefined;
    return {...record, ...board, ...administration, ...business, canManage, columns, statuses, unmappedStatuses: statuses.filter(({id}) => !mapped.has(id))};
  }

  async create(actor: Actor, projectId: string, input: CreateBoard) {
    if (actor.guest || actor.anonymous) throw new ApiError(403, 'FORBIDDEN', 'Permission denied');
    return this.db.transaction(async (tx) => {
      if (input.kind === 'business') {
        await lockIssueConfiguration(tx.client);
        await lockProjectIssueConfiguration(tx.client, projectId, 'write');
      }
      await this.access.lockPermissionChanges(tx.client, 'shared');
      await this.access.requireProject(actor, input.filterId ? 'board.view' : 'board.manage',
        projectId, tx.client, undefined, input.filterId ? 'read' : 'write');
      await this.access.lockProjectArchive(tx.client, projectId);
      if (await this.access.isProjectArchived(projectId, tx.client))
        throw new ApiError(409, 'PROJECT_ARCHIVED', 'Project is archived and read-only');
      if (input.kind === 'business' && input.filterId)
        throw new ApiError(400, 'INVALID_INPUT', 'Business boards use the project workflow');
      await this.validateComposition(actor, input, tx.client);
      await tx.client.query('SELECT id FROM projects WHERE id=$1 FOR NO KEY UPDATE', [projectId]);
      await requireLiveMutationToken(tx.client, actor, projectId);
      const {rows: [board]} = await tx.client.query<BoardRecord>(
        `INSERT INTO boards(project_id,name,kind,filter_id,location_project_id,location_user_id)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (project_id,name) DO NOTHING RETURNING ${boardFields}`,
        [projectId, input.name, input.kind, input.filterId ?? null,
          input.location?.kind === 'project' ? input.location.id : null,
          input.location?.kind === 'user' ? input.location.id : null],
      );
      if (!board) throw new ApiError(409, 'BOARD_NAME_CONFLICT', 'A board already uses that name');
      const visible = this.access.accessibleProjects(actor, 'board.view', 'read');
      const values: unknown[] = input.filterId ? [...visible.values] : [projectId];
      const projectIds = input.filterId ? 'ARRAY(SELECT id FROM (' + visible.sql + ') board_projects)' : 'ARRAY[$1::uuid]';
      const boardParam = '$' + values.push(board.id);
      const kindParam = '$' + values.push(board.kind);
      await tx.client.query(`SELECT board_initialize_status_columns(${boardParam},${projectIds},${kindParam})`, values);
      await this.saveAdministrators(tx.client, board.id, [...new Set([actor.id, ...(input.administratorIds ?? [])])],
        input.administratorGroupIds ?? []);
      this.changed(tx, board, actor);
      return this.publicDetail(actor, board.id, tx.client);
    });
  }

  addBusinessStatus(actor: Actor, id: string, input: AddBoardStatus,
    append: (tx: Transaction, projectId: string) => Promise<void>) {
    return this.db.transaction(async tx => {
      await lockIssueConfiguration(tx.client);
      const scope = await this.readable(actor, id, tx.client);
      await lockProjectIssueConfiguration(tx.client, scope.projectId, 'write');
      const board = await this.requireManagement(actor, id, tx.client);
      requireBoardVersion(board, input.version);
      if (board.kind !== 'business')
        throw new ApiError(400, 'INVALID_INPUT', 'Only a business board can add a workflow column');
      await append(tx, board.projectId);
      this.changed(tx, board, actor);
      return this.publicDetail(actor, id, tx.client);
    });
  }

  async update(actor: Actor, id: string, input: UpdateBoard) {
    return this.db.transaction(async (tx) => {
      const {client} = tx;
      const scope = await this.readable(actor, id, client, false, true);
      if (scope.kind === 'business') {
        await lockIssueConfiguration(client);
        await lockProjectIssueConfiguration(client, scope.projectId, 'write');
      }
      const board = await this.requireManagement(actor, id, client);
      requireBoardVersion(board, input.version);
      const nextFilter = input.filterId === undefined ? board.filterId : input.filterId;
      if (board.filterId && !nextFilter)
        await this.access.requireProject(actor, 'board.manage', board.projectId, client, undefined, 'write');
      if (board.kind === 'business' && (nextFilter || input.columns.some(column => column.backlog || column.statusIds.length !== 1)))
        throw new ApiError(400, 'INVALID_INPUT', 'Business board columns must each use one project status');
      await this.validateComposition(actor, input, client);
      if (board.kind === 'scrum' && input.columns.some(({backlog}) => backlog))
        throw new ApiError(400, 'INVALID_INPUT', 'Only Kanban boards can hide a backlog column');
      const current = await this.detail(actor, id, client, true);
      const ownColumns = new Set(current.columns.map((column) => column.id));
      const visible = this.access.accessibleProjects(actor, 'board.view', 'read');
      const {rows: allowed} = await client.query<{id: string}>(
        nextFilter ? `SELECT s.id,s.project_id FROM issue_statuses s WHERE s.project_id IN (SELECT id FROM (${visible.sql}) board_projects)`
          : 'SELECT id,project_id FROM issue_statuses WHERE project_id=$1', nextFilter ? visible.values : [board.projectId],
      );
      const allStatuses = new Set(allowed.map(({id}) => id));
      const statusIds = input.columns.flatMap((column) => column.statusIds);
      if (board.kind === 'business' && statusIds.length !== allStatuses.size)
        throw new ApiError(400, 'INVALID_INPUT', 'Business boards must show all project statuses');
      for (const {id: columnId} of input.columns)
        if (columnId && !ownColumns.has(columnId)) throw columnMissing();
      if (statusIds.some((statusId) => !allStatuses.has(statusId)))
        throw new ApiError(404, 'NOT_FOUND', 'Issue status not found in this project');
      const oldFilters = new Map(current.quickFilters.map(({id, q}) => [id, q]));
      const quickFilters = input.quickFilters?.map(({id, ...filter}) => {
        if (id && !oldFilters.has(id)) throw new ApiError(404, 'NOT_FOUND', 'Quick filter not found on this board');
        return {id: id ?? randomUUID(), ...filter};
      });
      const settings = input.presentation;
      const fieldIds = (presentation: Board['presentation']) => [
        ...(presentation?.cardLayout?.board ?? []),
        ...(presentation?.cardLayout?.backlog ?? []),
        ...(presentation?.detail?.fields ?? []),
      ];
      const previousFields = new Set(fieldIds(current.presentation).map(id => id.toLowerCase()));
      const newFields = fieldIds(settings).filter(id => !previousFields.has(id.toLowerCase()));
      const estimate = settings?.estimation;
      const numeric = estimate?.mode === 'number' && (current.presentation?.estimation?.mode !== 'number' ||
        estimate.fieldId !== current.presentation.estimation.fieldId) ? estimate.fieldId : undefined;
      await lockStoredQueryFields(client, [], [...newFields, ...(numeric ? [numeric] : [])].map(id => 'cf[' + id + ']'));
      await validateBoardPresentationFields(client, this.access, actor, nextFilter ? null : board.projectId, newFields);
      if (numeric) await validateBoardEstimation(client, this.access, actor, nextFilter ? null : board.projectId, estimate);
      const zone = settings?.calendar?.timeZone;
      if (zone && !(await client.query('SELECT 1 FROM pg_timezone_names WHERE lower(name)=lower($1)', [zone])).rowCount)
        throw new ApiError(400, 'INVALID_INPUT', 'Unknown time zone');
      if (board.kind !== 'kanban' && (settings?.kanbanSubFilter || settings?.hideReleased))
        throw new ApiError(400, 'INVALID_INPUT', 'The release sub-filter is available on Kanban boards');
      const presentationQueries = (presentation: Board['presentation']) => [
        ...(presentation?.lanes?.map(({q}) => q) ?? []),
        ...(presentation?.colors?.mode === 'query' ? presentation.colors.rules.map(({q}) => q) : []),
        ...(presentation?.kanbanSubFilter ? [presentation.kanbanSubFilter] : []),
      ];
      const existing = new Set(presentationQueries(current.presentation));
      const changedQueries = [...new Set([
        ...(quickFilters?.filter(({id, q}) => oldFilters.get(id) !== q).map(({q}) => q) ?? []),
        ...presentationQueries(settings).filter(query => !existing.has(query)),
      ])];
      if (changedQueries.length) {
        const fields = await this.queries.matchSnapshot(actor, async (_client,prepare,bindings) => {
          for (const query of changedQueries) await prepare(query);
          return changedQueries.flatMap(bindings);
        });
        await lockStoredQueryFields(client,fields);
      }

      const {rowCount} = await client.query(
        'SELECT id FROM issue_statuses WHERE id=ANY($1::uuid[]) FOR KEY SHARE', [statusIds],
      );
      if (rowCount !== statusIds.length) throw new ApiError(404, 'NOT_FOUND', 'Issue status not found in this project');
      const {rows: [project]} = await client.query('SELECT id FROM projects WHERE id=$1 FOR NO KEY UPDATE', [board.projectId]);
      if (!project) throw boardMissing();
      const name = input.name === current.name ? board.name : input.name;
      if (await this.nameTaken(board, name, client))
        throw new ApiError(409, 'BOARD_NAME_CONFLICT', 'A board already uses that name');
      await client.query(
        `UPDATE boards SET name=$2,stock_name=stock_name AND name=$2,swimlanes=$3,quick_filters=coalesce($4::jsonb,quick_filters),filter_id=$5,
          location_project_id=$6,location_user_id=$7,
          hide_done_after_days=CASE WHEN $8::boolean THEN $9::integer ELSE hide_done_after_days END,
          presentation=presentation || $10::jsonb,version=version+1 WHERE id=$1`,
        [id, name, input.swimlanes, quickFilters === undefined ? null : JSON.stringify(quickFilters), nextFilter ?? null,
          (input.location ?? board.location)?.kind === 'project' ? (input.location ?? board.location)!.id : null,
          (input.location ?? board.location)?.kind === 'user' ? (input.location ?? board.location)!.id : null,
          input.hideDoneAfterDays !== undefined, input.hideDoneAfterDays ?? null, JSON.stringify(settings ?? {})],
      );

      const {rows: hidden} = nextFilter ? await client.query<{column_id: string; status_id: string}>(
        'SELECT column_id,status_id FROM board_column_statuses WHERE board_id=$1 AND NOT (status_id=ANY($2::uuid[]))',
        [id, [...allStatuses.keys()]],
      ) : {rows: []};
      const {rows: previous} = await client.query<{id: string; name: string; stock_status_category: string | null}>(
        'DELETE FROM board_columns WHERE board_id=$1 RETURNING id,name,stock_status_category', [id]);
      const originals = new Map(previous.map(column => [column.id, column]));
      const displayed = new Map(current.columns.map(column => [column.id, column.name]));
      const columns = input.columns.map(column => {
        const original = column.id ? originals.get(column.id) : undefined;
        const unchanged = original && (original.name === column.name || displayed.get(original.id) === column.name);
        return {...column, name: unchanged ? original.name : column.name,
          wipMinimum: column.wipMinimum === undefined
            ? current.columns.find(({id}) => id === column.id)?.wipMinimum ?? null : column.wipMinimum,
          stockStatusCategory: unchanged ? original.stock_status_category : null,
          statusIds: [...column.statusIds, ...hidden.filter(({column_id}) => column.id === column_id).map(({status_id}) => status_id)],
        };
      });
      if (columns.some(({wipMinimum, wipLimit}) => wipMinimum !== null && wipLimit !== null && wipMinimum > wipLimit))
        throw new ApiError(400, 'INVALID_INPUT', 'Minimum WIP must not exceed maximum');
      await client.query(
        `WITH incoming AS (
          SELECT coalesce(x.id,gen_random_uuid()) AS id,x.name,x."wipLimit",x."wipMinimum",x.backlog,x."statusIds",x."stockStatusCategory",
            ordinality-1 AS position
          FROM ROWS FROM(jsonb_to_recordset($2::jsonb) AS
            (id uuid,name text,"wipLimit" int,"wipMinimum" int,backlog boolean,"statusIds" uuid[],"stockStatusCategory" text)) WITH ORDINALITY x
         ), columns AS (
          INSERT INTO board_columns(id,board_id,name,position,wip_limit,wip_minimum,backlog,stock_status_category)
          SELECT id,$1,name,position,"wipLimit","wipMinimum",backlog,"stockStatusCategory" FROM incoming RETURNING id
         )
         INSERT INTO board_column_statuses(project_id,board_id,column_id,status_id)
         SELECT s.project_id,$1,c.id,s.id FROM columns c JOIN incoming i ON i.id=c.id
         JOIN issue_statuses s ON s.id=ANY(i."statusIds")`,
        [id, JSON.stringify(columns)],
      );
      if (input.administratorIds !== undefined || input.administratorGroupIds !== undefined)
        await this.saveAdministrators(client, id, input.administratorIds, input.administratorGroupIds);
      this.changed(tx, board, actor);
      return this.publicDetail(actor, id, client);
    });
  }

  async candidates(actor: Actor, id: string, kind: 'user' | 'group', q: string, page: {limit: number; cursor?: string}) {
    const board = await this.readable(actor, id, this.db.pool, false, true);
    if (!await this.canManage(actor, board, this.db.pool)) throw new ApiError(403, 'FORBIDDEN', 'Permission denied');
    const people = `${selectablePerson('p')} AND NOT p.service_account AND ${guestDirectoryFilter('$2', 'p.id')}`;
    const source = kind === 'user' ? `users p WHERE ${people}`
      : 'permission_groups p WHERE true';
    return queryPage<{id: string; name: string}>(this.db, {
      sql: `SELECT p.id,p.name FROM ${source} AND strpos(lower(p.name),lower($1))>0`,
      values: kind === 'user' ? [q, actor.id] : [q],
    }, page, {keys: [{column: 'name'}], id: {column: 'id'}});
  }

  async delete(actor: Actor, id: string, version?: number) {
    return this.db.transaction(async tx => {
      const board = await this.requireManagement(actor, id, tx.client);
      if (version !== undefined) requireBoardVersion(board, version);
      await tx.client.query('DELETE FROM boards WHERE id=$1', [id]);
      tx.publish({type: 'board.deleted', payload: {boardId: id, projectId: board.projectId, boardFilterId: board.filterId ?? null, actorId: actor.id}});
      return {id, projectId: board.projectId};
    });
  }

  private async validateComposition(actor: Actor, input: Composition, client: IssueConnection) {
    if (input.filterId) await this.filters.find(actor, input.filterId, client, true);
    if (input.location?.kind === 'project') {
      await this.access.requireProject(actor, 'board.view', input.location.id, client);
      const {rowCount} = await client.query('SELECT id FROM projects WHERE id=$1 FOR KEY SHARE', [input.location.id]);
      if (!rowCount) throw new ApiError(404, 'NOT_FOUND', 'Project not found');
    }
    if (input.location?.kind === 'user' && input.location.id !== actor.id) {
      if (!await this.access.can(actor, 'board.configureSystem', {}, client))
        throw new ApiError(403, 'FORBIDDEN', 'Choose your own personal location');
      if (actor.sessionId) await this.access.requireAdminVerification(actor, {client});
      const {rowCount} = await client.query(`SELECT 1 FROM users WHERE id=$1 AND ${selectablePerson('users')} FOR KEY SHARE`, [input.location.id]);
      if (!rowCount) throw new ApiError(404, 'NOT_FOUND', 'User not found');
    }
    if (input.administratorIds?.length) {
      const {rowCount} = await client.query(`SELECT 1 FROM users WHERE id=ANY($1::uuid[]) AND ${selectablePerson('users')} AND NOT service_account FOR KEY SHARE`,
        [input.administratorIds]);
      if (rowCount !== input.administratorIds.length) throw new ApiError(404, 'NOT_FOUND', 'User not found');
    }
    if (input.administratorGroupIds?.length) {
      const {rowCount} = await client.query('SELECT 1 FROM permission_groups WHERE id=ANY($1::uuid[]) FOR KEY SHARE', [input.administratorGroupIds]);
      if (rowCount !== input.administratorGroupIds.length) throw new ApiError(404, 'NOT_FOUND', 'Group not found');
    }
  }

  private async saveAdministrators(client: IssueConnection, boardId: string, users?: string[], groups?: string[]) {
    if (users !== undefined) {
      await client.query('DELETE FROM board_administrators WHERE board_id=$1 AND user_id IS NOT NULL', [boardId]);
      await client.query('INSERT INTO board_administrators(board_id,user_id) SELECT $1,unnest($2::uuid[])', [boardId, users]);
    }
    if (groups !== undefined) {
      await client.query('DELETE FROM board_administrators WHERE board_id=$1 AND group_id IS NOT NULL', [boardId]);
      await client.query('INSERT INTO board_administrators(board_id,group_id) SELECT $1,unnest($2::uuid[])', [boardId, groups]);
    }
  }

  private async nameTaken(board: BoardRecord, name: string, client: IssueConnection) {
    return !!(await client.query('SELECT 1 FROM boards WHERE project_id=$1 AND name=$2 AND id<>$3', [
      board.projectId, name, board.id,
    ])).rowCount;
  }

  private changed(tx: Transaction, board: BoardRecord, actor: Actor) {
    tx.publish({type: 'board.changed', payload: {boardId: board.id, projectId: board.projectId, actorId: actor.id}});
  }
}

registerStoredQueryDependencies('board-filter', ({access,actor,bind,read}) => {
  const boards = access.accessibleProjects(actor,'board.view','read');
  const projectVisible = `b.project_id IN (SELECT id FROM (${bind(boards.sql,boards.values)}) allowed)`;
  const sharing = readableFilterSharing(access,actor,'f');
  const filterVisible = `coalesce(${bind(sharing.predicate,sharing.values)},false)`;
  return read(`SELECT coalesce(item.id,b.id::text) AS id,coalesce(item.name,b.name) AS name,
    b.id AS "containerId",b.name AS "containerName",item.queries,item.columns,
    CASE WHEN b.filter_id IS NULL THEN ${projectVisible}
      ELSE f.id IS NOT NULL AND ${filterVisible}${actor.token?.pluginProjectIds ? ' AND '+projectVisible : ''} END AS readable,
    CASE WHEN b.filter_id IS NULL THEN b.project_id WHEN f.share_kind='public' THEN f.project_id END AS "projectId"
    FROM boards b LEFT JOIN query_saved_filters f ON f.id=b.filter_id
    CROSS JOIN LATERAL (
      SELECT quick.value->>'id' AS id,quick.value->>'name' AS name,ARRAY[quick.value->>'q'] AS queries,ARRAY[]::text[] AS columns
      FROM jsonb_array_elements(b.quick_filters) AS quick(value) WHERE ${possibleStoredFieldReferences("quick.value->>'q'")}
      UNION ALL
      SELECT NULL,NULL,ARRAY(
        SELECT query FROM (
          SELECT s->>'q' AS query FROM jsonb_array_elements(coalesce(b.presentation->'lanes','[]'::jsonb)) s
          UNION ALL
          SELECT s->>'q' FROM jsonb_array_elements(coalesce(b.presentation->'colors'->'rules','[]'::jsonb)) s
          UNION ALL
          SELECT b.presentation->>'kanbanSubFilter'
        ) terms WHERE ${possibleStoredFieldReferences('query')}
      ),ARRAY(
        SELECT 'cf[' || field || ']' FROM (
          SELECT jsonb_array_elements_text(coalesce(b.presentation->'cardLayout'->'board','[]'::jsonb)) AS field
          UNION
          SELECT jsonb_array_elements_text(coalesce(b.presentation->'cardLayout'->'backlog','[]'::jsonb))
          UNION
          SELECT jsonb_array_elements_text(coalesce(b.presentation->'detail'->'fields','[]'::jsonb))
          UNION
          SELECT b.presentation->'estimation'->>'fieldId'
        ) fields WHERE length(field)=36
      ) WHERE b.presentation<>'{}'::jsonb
    ) item`);
});
