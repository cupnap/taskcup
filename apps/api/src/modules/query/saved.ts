import {siteDefaultShare} from '../../core/site-settings';
import {ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {Controller, Delete, Get, HttpCode, Inject, Injectable, Patch, Post, Put, Req, UseFilters} from '@nestjs/common';
import {
  defaultQueryColumns, directoryEntrySchema, idSchema, pageResultSchema, pageSchema, queryAdminFilterSchema,
  queryFilterCreateSchema, queryFilterOwnerSchema, queryFilterUpdateSchema, querySavedFilterSchema,
  querySystemFilterSchema, searchPageSchema, tokenAllows,
  type Actor, type QueryFilterPermission, type QueryFilterShare, type QuerySavedFilter, type QuerySystemFilter,
} from '@taskcup/shared';
import {z} from 'zod';
import type {PoolClient} from 'pg';
import {AccessService, ApiError, Database, parse, Require, UnscopedParams, type ActorRequest} from '../../core';
import {byName, queryPage} from '../../core/pagination';
import {requireLiveMutationToken} from '../../core/token-admission';
import type {IssueConnection} from '../issues';
import {QueryBusyFilter} from './execution';
import {readableFilterSharing, replaceFilterPermissions, requireFilterPerson, requireShare, sharingProject, visibleFilterPerson} from './filter-sharing';
import {QueryService} from './search';
import {lockStoredQueryFields} from './stored-fields';
import {possibleStoredFieldReferences, registerStoredQueryDependencies} from './field-dependencies';
import {pauseUnsharedSubscriptions, toggleLegacySubscription} from './subscriptions';

export {readableFilterSharing, readableSharing, requireShare, sharingProject} from './filter-sharing';

const emptyQuery = z.object({}).strict();
const accessQuery = emptyQuery.extend({access: z.literal('true').optional()});
const listQuery = pageSchema.extend(accessQuery.shape);
const filterPeopleQuery = searchPageSchema.extend({id: idSchema.optional()});
const filterRolesQuery = searchPageSchema.extend({projectId: idSchema});
const missingFilter = () => new ApiError(404, 'NOT_FOUND', 'Saved filter not found');
const onlyOwner = () => new ApiError(403, 'FORBIDDEN', 'Only the owner can change these filter settings');
const nameMatch = (column: string, parameter: string) =>
  `(${parameter}::text IS NULL OR strpos(lower(${column}),lower(${parameter}))>0)`;

const systemFilters = [
  {id: 'my-open', q: 'assignee = currentUser() AND resolution IS EMPTY ORDER BY updated DESC'},
  {id: 'reported-by-me', q: 'reporter = currentUser() ORDER BY created DESC'},
  {id: 'all', q: 'ORDER BY created DESC'},
  {id: 'open', q: 'resolution IS EMPTY ORDER BY updated DESC'},
  {id: 'done', q: 'resolution IS NOT EMPTY ORDER BY updated DESC'},
  {id: 'viewed-recently', q: 'lastViewed >= -1w ORDER BY lastViewed DESC'},
  {id: 'created-recently', q: 'created >= -1w ORDER BY created DESC'},
  {id: 'resolved-recently', q: 'resolved >= -1w ORDER BY resolved DESC'},
  {id: 'updated-recently', q: 'updated >= -1w ORDER BY updated DESC'},
] satisfies QuerySystemFilter[];

type FilterRow = Omit<QuerySavedFilter, 'permissions'> & {permissions?: QueryFilterPermission[] | null};

@Injectable()
export class SavedFilters {
  constructor(
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(Database) private readonly db: Database,
  ) {}

  async savePreferences(actor: Actor, id: string, patch: {favorite?: boolean; subscribed?: boolean}, client: IssueConnection) {
    await client.query(
      `INSERT INTO query_filter_preferences AS pref (filter_id,user_id,favorite,subscribed)
       VALUES ($1,$2,coalesce($3,false),coalesce($4,false))
       ON CONFLICT (filter_id,user_id) DO UPDATE
       SET favorite=coalesce($3,pref.favorite),subscribed=coalesce($4,pref.subscribed)`,
      [id, actor.id, patch.favorite, patch.subscribed],
    );
  }

  readable(actor: Actor, expanded = false, administering = false, projectOnly = false) {
    const share = readableFilterSharing(this.access, actor, 'f', projectOnly);
    const write = tokenAllows(actor, 'query.filters.write', true);
    const transfer = tokenAllows(actor, 'query.filters.transfer', true);
    const metadata = expanded ? `,
        ${write} AND ${share.edit} AS "canEdit",
        ${write} AND (${share.owner}) AS "canManageSharing",
        ${transfer} AND ${administering} AS "canTransfer",
        CASE WHEN ${share.owner} THEN ${share.permissions} END AS "permissions"` : '';
    return {values: share.values, sql: `SELECT f.id,f.owner_id AS "ownerId",f.name,f.q,f.columns,
        ${share.share} AS share,
        coalesce(pref.favorite,false) AS favorite,coalesce(pref.subscribed,false) AS subscribed${metadata}
      FROM query_saved_filters f
      LEFT JOIN query_filter_preferences pref ON pref.filter_id=f.id AND pref.user_id=${share.user}
      WHERE ${share.predicate}`};
  }

  async list(actor: Actor, page: {limit: number; cursor?: string}, projectOnly = false) {
    const result = await queryPage<FilterRow>(this.db, this.readable(actor, false, false, projectOnly), page, byName);
    return {...result, items: result.items.map(filterMetadata)};
  }

  async find(actor: Actor, id: string, connection: IssueConnection = this.db.pool,
    lock: boolean | 'share' = false, expanded = false,
  ): Promise<QuerySavedFilter> {
    const administering = expanded && await this.access.can(actor, 'query.filters.admin', {}, connection, 'read');
    const source = this.readable(actor, expanded, administering);
    const param = '$'+source.values.push(id);
    const {rows} = await connection.query<FilterRow>(
      source.sql+' AND f.id='+param+(lock === 'share' ? ' FOR SHARE OF f' : lock ? ' FOR UPDATE OF f' : ''), source.values,
    );
    if (!rows[0]) throw missingFilter();
    // A writer may replace the grant rows while this statement waits for the filter lock.
    // Re-evaluate those grants in the snapshot taken after the lock was acquired.
    if (lock) return this.find(actor, id, connection, false, expanded);
    return filterMetadata(rows[0]);
  }

  exportSource(actor: Actor, q: string | undefined, filterId: string | undefined) {
    if (q !== undefined || filterId === undefined) return q ?? '';
    return async (client: IssueConnection) => (await this.find(actor, filterId, client)).q;
  }

  reader(actor:Actor,filterId:string|undefined) {
    if (!filterId) return undefined;
    return async (client:IssueConnection)=>{
      const {share}=await this.find(actor,filterId,client);
      return share.kind==='public' && share.id ? {...actor,readProjectId:share.id} : actor;
    };
  }

  async readableTexts(actor: Actor, ids: string[], connection: IssueConnection) {
    if (!ids.length) return new Map<string,{q:string;projectId:string|null}>();
    const share = readableFilterSharing(this.access, actor, 'f');
    const param = '$' + share.values.push(ids);
    const { rows } = await connection.query<{id:string;q:string;projectId:string|null}>(
      `SELECT f.id,f.q,CASE WHEN f.share_kind='public' THEN f.project_id END AS "projectId" FROM query_saved_filters f WHERE f.id=ANY(${param}::uuid[]) AND ${share.predicate}`,
      share.values,
    );
    return new Map(rows.map(({id,q,projectId}) => [id,{q,projectId}]));
  }
}

const shareId = (share: QueryFilterShare) => 'id' in share ? share.id ?? null : null;
const sameShare = (a: QueryFilterShare, b: QueryFilterShare) => a.kind === b.kind && shareId(a) === shareId(b);

function filterMetadata({permissions, ...filter}: FilterRow): QuerySavedFilter {
  return permissions ? {...filter, permissions} : filter;
}

@UseFilters(QueryBusyFilter)
@Controller('query')
@Require('query.search')
export class SavedFiltersController {
  constructor(
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(Database) private readonly db: Database,
    @Inject(QueryService) private readonly search: QueryService,
    @Inject(SavedFilters) private readonly filters: SavedFilters,
  ) {}

  @Get('groups')
  @ApiResponse(pageResultSchema(directoryEntrySchema))
  groups(@Req() req: ActorRequest, @ApiQuery(pageSchema) query: unknown) {
    return queryPage<{id: string; name: string}>(this.db, {
      sql: `SELECT g.id,g.name FROM permission_groups g
        JOIN permission_effective_group_members m ON m.group_id=g.id WHERE m.user_id=$1`, values: [req.actor.id],
    }, parse(pageSchema, query), byName);
  }

  @Get('filter-people')
  @ApiResponse(pageResultSchema(directoryEntrySchema))
  async people(@Req() req: ActorRequest, @ApiQuery(filterPeopleQuery) query: unknown) {
    const page = parse(filterPeopleQuery, query);
    const browse = await this.access.can(req.actor, 'query.filters.admin') ||
      await this.access.can(req.actor, 'permission-directory.people.browse');
    if (!browse) throw new ApiError(403, 'FORBIDDEN', 'Permission to browse accounts is required');
    return queryPage<{id: string; name: string}>(this.db, {
      sql: `SELECT u.id,u.name FROM users u WHERE ${visibleFilterPerson('$1')}
        AND ($2::uuid IS NULL OR u.id=$2) AND ${nameMatch('u.name', '$3')}`,
      values: [req.actor.id, page.id ?? null, page.q ?? null],
    }, page, byName);
  }

  @Get('filter-roles')
  @ApiResponse(pageResultSchema(directoryEntrySchema))
  async roles(@Req() req: ActorRequest, @ApiQuery(filterRolesQuery) query: unknown) {
    const page = parse(filterRolesQuery, query);
    if (!await this.access.can(req.actor, 'project.view', {projectId: page.projectId}, undefined, 'read'))
      throw new ApiError(404, 'NOT_FOUND', 'Project not found');
    return queryPage<{id: string; name: string}>(this.db, {
      sql: `SELECT id,name FROM permission_roles WHERE ${nameMatch('name', '$1')}`,
      values: [page.q ?? null],
    }, page, byName);
  }

  @Get('system-filters')
  @ApiResponse(z.object({items: z.array(querySystemFilterSchema)}))
  system(@ApiQuery(emptyQuery) query: unknown) {
    parse(emptyQuery, query);
    return {items: systemFilters};
  }

  @Get('admin-filters')
  @Require('query.filters.admin')
  @ApiResponse(pageResultSchema(queryAdminFilterSchema))
  administrate(@ApiQuery(searchPageSchema) query: unknown) {
    const page = parse(searchPageSchema, query);
    return queryPage<Pick<QuerySavedFilter, 'id' | 'name' | 'ownerId'> & {ownerName: string}>(this.db, {
      sql: `SELECT f.id,f.name,f.owner_id AS "ownerId",u.name AS "ownerName" FROM query_saved_filters f
        JOIN users u ON u.id=f.owner_id WHERE ${nameMatch('f.name', '$1')}`,
      values: [page.q ?? null],
    }, page, byName);
  }

  @Get('filters')
  @ApiResponse(pageResultSchema(querySavedFilterSchema))
  async list(@Req() req: ActorRequest, @ApiQuery(listQuery) query: unknown) {
    const {access, ...page} = parse(listQuery, query);
    const administering = !!access && await this.access.can(req.actor, 'query.filters.admin');
    const result = await queryPage<FilterRow>(this.db, this.filters.readable(req.actor, !!access, administering), page, byName);
    return {...result, items: result.items.map(filterMetadata)};
  }

  @Post('filters')
  @Require('query.filters.write')
  @ApiResponse(querySavedFilterSchema)
  async create(@Req() req: ActorRequest, @ApiBody(queryFilterCreateSchema) body: unknown, @ApiQuery(accessQuery) query: unknown) {
    const {access} = parse(accessQuery, query);
    const {name, q, share: chosenShare, columns, permissions} = parse(queryFilterCreateSchema, body);
    const bindings = await this.search.validate(req.actor, q, undefined, columns);
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.requireWrite(req.actor, client);
      const share = chosenShare ?? await siteDefaultShare(client, req.actor);
      await requireShare(this.access, req.actor, share, client);
      await lockStoredQueryFields(client, bindings, columns);
      const {rows: [saved]} = await client.query<{id: string}>(
        `INSERT INTO query_saved_filters(owner_id,name,q,share_kind,project_id,group_id,columns)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [req.actor.id, name, q, share.kind, sharingProject(share), share.kind === 'group' ? share.id : null,
          columns ?? defaultQueryColumns],
      );
      if (permissions?.length) await replaceFilterPermissions(this.access, req.actor, saved!.id, permissions, client);
      tx.publish({type: 'query.filters.changed', payload: {filterId: saved!.id, operation: 'created'}});
      return this.filters.find(req.actor, saved!.id, client, false, !!access);
    });
  }

  @Get('filters/:filterId')
  @UnscopedParams('filterId')
  @ApiResponse(querySavedFilterSchema)
  detail(@Req() req: ActorRequest, @ApiParam('filterId', idSchema) id: string, @ApiQuery(accessQuery) query: unknown) {
    const {access} = parse(accessQuery, query);
    return this.filters.find(req.actor, parse(idSchema, id), undefined, false, !!access);
  }

  @Patch('filters/:filterId')
  @Require('query.filters.write')
  @UnscopedParams('filterId')
  @ApiResponse(querySavedFilterSchema)
  async update(@Req() req: ActorRequest, @ApiParam('filterId', idSchema) id: string, @ApiBody(queryFilterUpdateSchema) body: unknown, @ApiQuery(accessQuery) query: unknown) {
    const {access} = parse(accessQuery, query);
    id = parse(idSchema, id);
    const patch = parse(queryFilterUpdateSchema, body);
    const settings = patch.share !== undefined || patch.permissions !== undefined;
    const changes = settings || patch.name !== undefined || patch.q !== undefined || patch.columns !== undefined;
    let bindings: Awaited<ReturnType<QueryService['validate']>> = [];
    if (patch.q !== undefined || patch.columns !== undefined) {
      const current = await this.filters.find(req.actor, id, undefined, false, true);
      if (!current.canEdit) throw onlyOwner();
      bindings = await this.search.validate(req.actor, patch.q, undefined, patch.columns);
    }
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.requireWrite(req.actor, client);
      const filter = await this.filters.find(req.actor, id, client, true, changes);
      if (changes) {
        if (!filter.canEdit || (settings && filter.ownerId !== req.actor.id)) throw onlyOwner();
        const share = patch.share ?? filter.share;
        if (filter.ownerId === req.actor.id && patch.share !== undefined && !sameShare(patch.share, filter.share))
          await requireShare(this.access, req.actor, share, client);
        await lockStoredQueryFields(client, bindings, patch.columns);
        await client.query(
          'UPDATE query_saved_filters SET name=$2,q=$3,share_kind=$4,project_id=$5,group_id=$6,columns=$7 WHERE id=$1',
          [id, patch.name ?? filter.name, patch.q ?? filter.q, share.kind,
            sharingProject(share), share.kind === 'group' ? share.id : null, patch.columns ?? filter.columns],
        );
        if (patch.permissions) await replaceFilterPermissions(this.access, req.actor, id, patch.permissions, client);
        if (settings) await pauseUnsharedSubscriptions(client,this.filters,id);
        tx.publish({type: 'query.filters.changed', payload: {filterId: id, operation: 'updated'}});
      }
      if (patch.subscribed !== undefined) await toggleLegacySubscription(tx, req.actor, id, patch.subscribed);
      if (patch.favorite !== undefined) {
        await this.filters.savePreferences(req.actor, id, {favorite:patch.favorite}, client);
      }
      return this.filters.find(req.actor, id, client, false, !!access);
    });
  }

  @Put('filters/:filterId/owner')
  @Require('query.filters.transfer')
  @UnscopedParams('filterId')
  @HttpCode(204)
  transfer(@Req() req: ActorRequest, @ApiParam('filterId', idSchema) id: string,
    @ApiQuery(emptyQuery) query: unknown, @ApiBody(queryFilterOwnerSchema) body: unknown,
  ) {
    parse(emptyQuery, query);
    id = parse(idSchema, id);
    const ownerId = parse(queryFilterOwnerSchema, body).ownerId.toLowerCase();
    return this.db.transaction(async tx => {
      const {client} = tx;
      const actor = req.actor;
      await this.access.lockPermissionChanges(client, 'shared');
      await requireLiveMutationToken(client, actor);
      if (!await this.access.can(actor, 'query.filters.transfer', {}, client, 'write'))
        throw new ApiError(403, 'FORBIDDEN', 'Permission denied');
      await this.access.verifyAdminAction(actor, 'query.filters.transfer', {client});
      const {rows: [filter]} = await client.query<{owner_id: string}>(
        'SELECT owner_id FROM query_saved_filters WHERE id=$1 FOR UPDATE', [id],
      );
      if (!filter) throw missingFilter();
      if (filter.owner_id === ownerId) return;
      await requireFilterPerson(this.access, actor, ownerId, client, true);
      await client.query('UPDATE query_saved_filters SET owner_id=$2 WHERE id=$1', [id, ownerId]);
      await pauseUnsharedSubscriptions(client,this.filters,id);
      tx.publish({type: 'query.filters.changed', payload: {filterId: id, operation: 'owner-transferred'}});
    });
  }

  @Delete('filters/:filterId')
  @Require('query.filters.write')
  @HttpCode(204)
  @UnscopedParams('filterId')
  delete(@Req() req: ActorRequest, @ApiParam('filterId', idSchema) id: string, @ApiQuery(emptyQuery) query: unknown) {
    parse(emptyQuery, query);
    id = parse(idSchema, id);
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.requireWrite(req.actor, client);
      const filter = await this.filters.find(req.actor, id, client, true);
      if (filter.ownerId !== req.actor.id) throw onlyOwner();
      await client.query('DELETE FROM query_saved_filters WHERE id=$1', [id]);
      tx.publish({type: 'query.filters.changed', payload: {filterId: id, operation: 'deleted'}});
    });
  }

  private async requireWrite(actor: Actor, client: PoolClient) {
    await this.access.lockPermissionChanges(client, 'shared');
    await requireLiveMutationToken(client, actor);
    if (!await this.access.can(actor, 'query.filters.write', {}, client, 'write'))
      throw new ApiError(403, 'FORBIDDEN', 'Permission denied');
  }
}

registerStoredQueryDependencies('saved-filter', ({access,actor,bind,read}) => {
  const sharing = readableFilterSharing(access,actor,'f');
  return read(`SELECT f.id,f.name,ARRAY[f.q] AS queries,f.columns,${bind(sharing.predicate,sharing.values)} AS readable,
    CASE WHEN f.share_kind='public' THEN f.project_id END AS "projectId"
    FROM query_saved_filters f WHERE ${possibleStoredFieldReferences('f.q')} OR EXISTS (
      SELECT FROM unnest(f.columns) AS column_name WHERE lower(column_name) LIKE 'cf[%'
    )`);
});
