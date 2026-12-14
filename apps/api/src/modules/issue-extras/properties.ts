import {Controller, Delete, Get, Header, HttpCode, Inject, Injectable, Put, Req, Res} from '@nestjs/common';
import {taskcupPipeline,
  entityPropertyKeyResponseSchema, entityPropertyKeySchema, entityPropertyResponseSchema, entityPropertyValueSchema,
  idSchema, issueKeySchema, pageResultSchema, pageSchema, type Actor, type EntityPropertyValue,
} from '@taskcup/shared';
import type {Response} from 'express';
import {z} from 'zod';
import {AccessService, ApiError, Database, parse, Require, UnscopedParams, type ActorRequest, type Transaction} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiJsonValueBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {auditContext} from '../../core/audit';
import {queryPage} from '../../core/pagination';
import {emptyRestQuery,restPageInput,restPageQuery,RestV3} from '../../core/rest-api';
import {requireLiveMutationToken} from '../../core/token-admission';
import {IssueScopeErrors, recordIssueChanges, registerIssueExtension} from '../issues';
import {readEntity} from './entity-read';
import {IssueExtras} from './service';

const projectEdit = 'issue-extras.project-properties.edit';
const issueEdit = 'issue-extras.properties.edit';
const userEdit = 'issue-extras.user-properties.edit';
const userManage = 'issue-extras.user-properties.manage';
const self = 'account.self';
const empty = z.object({}).strict();
const keyPage = pageResultSchema(entityPropertyKeyResponseSchema);
const maxPropertyBytes = 32768;
const maxAppProperties = 100;
const maxIssueProperties = 100;
const maxIssuePropertyBytes = 1024 * 1024;

const propertyMissing = () => new ApiError(404, 'NOT_FOUND', 'Property not found');
const invalidValue = () => new ApiError(400, 'INVALID_INPUT', 'Provide a valid JSON property value');
const denied = () => new ApiError(403, 'FORBIDDEN', 'Permission denied');
const utf8 = new TextDecoder('utf-8', {fatal: true});

registerIssueExtension({key: 'entityProperty', history: {labelKey: 'issue-extras.entityProperty'}});

function propertyValue(body: unknown) {
  if (!Buffer.isBuffer(body)) throw invalidValue();
  try {
    return JSON.parse(utf8.decode(body)) as unknown;
  } catch {
    throw invalidValue();
  }
}

function validatePropertyValue(value:unknown) {
  const parsed = entityPropertyValueSchema.safeParse(value);
  if (!parsed.success) throw invalidValue();
  if (Buffer.byteLength(JSON.stringify(parsed.data)) > maxPropertyBytes)
    throw new ApiError(400, 'INVALID_INPUT', 'Property value exceeds 32768 UTF-8 bytes');
  return parsed.data;
}

type Entity =
  | {kind: 'issue'; id: string; projectId: string}
  | {kind: 'project'; id: string}
  | {kind: 'user'; id: string}
  | {kind: 'app'; id: string};
const store = {
  issue: {table: 'issue_properties', ref: 'issue_id'},
  project: {table: 'project_properties', ref: 'project_id'},
  user: {table: 'user_properties', ref: 'user_id'},
  app: {table: 'app_properties', ref: 'installation_id'},
} as const;
type Property = {key: string; value: EntityPropertyValue};
type Operation = 'created' | 'updated' | 'deleted';
type Work<T> = (tx: Transaction, entity: Entity) => Promise<T>;

@Injectable()
export class EntityProperties {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(IssueExtras) private readonly issues: IssueExtras,
  ) {}

  issue<T>(actor: Actor, key: string | {id:string}, write: boolean, work: Work<T>) {
    if (write) return this.issues.change(actor, key, issueEdit, async (tx, issue) => {
      await this.access.requireProject(actor, 'issue.edit', issue.projectId, tx.client, issue.id, 'write');
      return work(tx, {kind: 'issue', id: issue.id, projectId: issue.projectId});
    });
    return readEntity(this.db, async (tx) => {
      const issue = await this.issues.read(actor, key, tx.client);
      return work(tx, {kind: 'issue', id: issue.id, projectId: issue.projectId});
    });
  }

  project<T>(actor: Actor, rawId: string, write: boolean, work: Work<T>) {
    const id = parse(idSchema, rawId).toLowerCase();
    const run = async (tx: Transaction) => {
      const {client} = tx;
      if (write) await this.access.lockPermissionChanges(client, 'shared');
      await this.access.requireProject(actor, 'project.view', id, client, undefined, 'read');
      if (write) await this.access.requireProject(actor, projectEdit, id, client, undefined, 'write');
      if (write && !(await client.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [id])).rowCount)
        throw new ApiError(404, 'NOT_FOUND', 'Project not found');
      if (write) await requireLiveMutationToken(client, actor, id);
      const context = auditContext.getStore();
      if (context) {
        context.projectId = id;
        context.objectId = id;
      }
      return work(tx, {kind: 'project', id});
    };
    return write ? this.db.transaction(run) : readEntity(this.db, run);
  }

  user<T>(actor: Actor, id: string, write: boolean, work: Work<T>) {
    const own = actor.id === id;
    const run = async (tx: Transaction) => {
      const {client} = tx;
      const action = own ? (write ? userEdit : self) : userManage;
      const intent = write ? 'write' : 'read';
      if (write) await this.access.lockPermissionChanges(client, 'shared');
      if (!(await this.access.can(actor, action, {}, client, intent))) throw denied();
      if (!own && actor.sessionId) {
        await this.access.requireAdminVerification(actor, {client, activity: false});
      }
      if (!(await client.query('SELECT id FROM users WHERE id=$1' + (write ? ' FOR UPDATE' : ''), [id])).rowCount)
        throw new ApiError(404, 'NOT_FOUND', 'User not found');
      if (write) await requireLiveMutationToken(client, actor);
      const context = auditContext.getStore();
      if (context) {
        context.objectId = id;
        // The controller admits authenticated users before choosing self/admin scope.
        // Record the stronger action only after the central permission check.
        if (!own) context.action = userManage;
      }
      return work(tx, {kind: 'user', id});
    };
    // PostgreSQL treats the WebSudo CTE as a write even when activity tracking is disabled.
    return write ? this.db.transaction(run) : readEntity(this.db, run, own || !actor.sessionId);
  }

  app<T>(actor: Actor, write: boolean, work: Work<T>) {
    const token = actor.token;
    if (!token?.pluginInstallationId) throw denied();
    const id = token.pluginInstallationId;
    return this.db.transaction(async (tx) => {
      const {client} = tx;
      // Lock before taking a fresh credential snapshot. A disabled or removed
      // installation cannot accept a write that was queued behind that change.
      await client.query('SELECT id FROM plugin_installations WHERE id=$1 FOR ' + (write ? 'UPDATE' : 'SHARE'), [id]);
      const {rows: [item]} = await client.query<{project_ids: string[] | null}>(
        `SELECT p.project_ids FROM plugin_installations p
         JOIN users u ON u.id=p.account_id AND u.active
         JOIN api_tokens t ON t.owner_id=u.id AND t.id=$2
         WHERE p.id=$1 AND p.enabled AND t.revoked_at IS NULL AND t.expires_at>statement_timestamp()
           AND plugin_credential_matches(p,t.id)
         FOR SHARE OF t`, [id, token.id],
      );
      if (!item) throw new ApiError(401, 'UNAUTHENTICATED', 'Active plugin credential required');
      const context = auditContext.getStore();
      if (context) {
        context.objectId = id;
        context.projectId = item.project_ids?.length === 1 ? item.project_ids[0]! : null;
      }
      return work(tx, {kind: 'app', id});
    });
  }

  list(tx: Transaction, entity: Entity, query: unknown) {
    const {table, ref} = store[entity.kind];
    return queryPage<{key: string}>(this.db, {
      sql: `SELECT key FROM ${table} WHERE ${ref}=$1`, values: [entity.id],
    }, parse(pageSchema, query), {keys: [], id: {column: 'key'}}, tx.client);
  }

  async read(tx: Transaction, entity: Entity, key: string) {
    const {table, ref} = store[entity.kind];
    const {rows: [row]} = await tx.client.query<Property>(
      `SELECT key,value FROM ${table} WHERE ${ref}=$1 AND key=$2`, [entity.id, key],
    );
    if (!row) throw propertyMissing();
    return row;
  }

  async put(tx: Transaction, entity: Entity, actor: Actor, key: string, body: unknown) {
    return this.putDecoded(tx,entity,actor,key,propertyValue(body));
  }

  async putDecoded(tx: Transaction, entity: Entity, actor: Actor, key: string, body: unknown) {
    const value = validatePropertyValue(body);
    const {table, ref} = store[entity.kind];
    const values = [entity.id, key, JSON.stringify(value)];
    const {rows: [existing]} = await tx.client.query<{changed: boolean}>(
      `SELECT value IS DISTINCT FROM $3::jsonb AS changed FROM ${table} WHERE ${ref}=$1 AND key=$2`, values,
    );
    if (entity.kind === 'issue' && (!existing || existing.changed))
      await this.checkIssueQuota(tx, entity.id, key, values[2]!, !!existing);
    if (!existing) {
      // App writes already hold their installation lock, including this quota check.
      if (entity.kind === 'app') {
        const {rows: [row]} = await tx.client.query<{count: number}>(
          'SELECT count(*)::int AS count FROM app_properties WHERE installation_id=$1', [entity.id],
        );
        if (row!.count >= maxAppProperties)
          throw new ApiError(409, 'APP_PROPERTY_LIMIT', 'App property limit reached');
      }
      await tx.client.query(`INSERT INTO ${table}(${ref},key,value) VALUES($1,$2,$3::jsonb)`, values);
      await this.changed(tx, entity, actor, 'created');
    } else if (existing.changed) {
      await tx.client.query(`UPDATE ${table} SET value=$3::jsonb WHERE ${ref}=$1 AND key=$2`, values);
      await this.changed(tx, entity, actor, 'updated');
    }
    return {status: existing ? 200 : 201, property: {key, value}};
  }

  private async checkIssueQuota(tx: Transaction, issueId: string, key: string, value: string, replacing: boolean) {
    // The issue row is locked for both property writes and removals.
    const {rows: [usage]} = await tx.client.query<{full: boolean; overBudget: boolean}>(`
      SELECT n >= $4 AS full, delta > 0 AND bytes + delta > $5 AS "overBudget"
      FROM (
        SELECT count(*) AS n, coalesce(sum(stored_bytes),0) AS bytes,
          octet_length($2::text) + octet_length($3::jsonb::text)
            - coalesce(max(stored_bytes) FILTER (WHERE key=$2),0) AS delta
        FROM (
          SELECT key,octet_length(key) + octet_length(value::text) AS stored_bytes
          FROM issue_properties WHERE issue_id=$1
        ) properties
      ) usage`, [issueId, key, value, maxIssueProperties, maxIssuePropertyBytes],
    );
    if (!replacing && usage!.full)
      throw new ApiError(409, 'ISSUE_PROPERTY_LIMIT', 'An issue can have at most 100 properties');
    if (usage!.overBudget)
      throw new ApiError(409, 'ISSUE_PROPERTY_BYTES_LIMIT', 'Issue properties cannot exceed 1 MiB in total');
  }

  async remove(tx: Transaction, entity: Entity, actor: Actor, key: string) {
    const {table, ref} = store[entity.kind];
    const {rowCount} = await tx.client.query(`DELETE FROM ${table} WHERE ${ref}=$1 AND key=$2`, [entity.id, key]);
    if (!rowCount) throw propertyMissing();
    await this.changed(tx, entity, actor, 'deleted');
  }

  private async changed(tx: Transaction, entity: Entity, actor: Actor, operation: Operation) {
    if (entity.kind === 'project') {
      tx.publish({type: 'issue-extras.project-property.changed', payload: {projectId: entity.id}});
    }
    if (entity.kind === 'issue') {
      await recordIssueChanges(tx, entity, actor.id, [{
        field: 'entityProperty', before: null, after: operation,
      }]);
      tx.publish({type: 'issue-extras.property.changed', payload: {projectId: entity.projectId, issueId: entity.id}});
    }
  }
}

function propertyKey(value: string) {
  return parse(entityPropertyKeySchema, value);
}

@Controller('issues/:issueKey/properties')
@Require('issue.view', 'issueKey')
@IssueScopeErrors()
export class IssuePropertiesController {
  constructor(@Inject(EntityProperties) private readonly properties: EntityProperties) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiResponse(keyPage)
  list(@Req() req: ActorRequest, @ApiParam('issueKey', issueKeySchema) key: string, @ApiQuery(pageSchema) query: unknown) {
    return this.properties.issue(req.actor, key, false, (tx, entity) => this.properties.list(tx, entity, query));
  }

  @Get(':propertyKey')
  @UnscopedParams('propertyKey')
  @Header('Cache-Control', 'no-store')
  @ApiResponse(entityPropertyResponseSchema)
  read(@Req() req: ActorRequest, @ApiParam('issueKey', issueKeySchema) key: string,
    @ApiParam('propertyKey', entityPropertyKeySchema) rawKey: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.properties.issue(req.actor, key, false, (tx, entity) => this.properties.read(tx, entity, propertyKey(rawKey)));
  }

  @Put(':propertyKey')
  @UnscopedParams('propertyKey')
  @Require(issueEdit, 'issueKey')
  @ApiAdditionalResponse(201, 409)
  @ApiResponse(entityPropertyResponseSchema)
  async put(@Req() req: ActorRequest, @ApiParam('issueKey', issueKeySchema) key: string,
    @ApiParam('propertyKey', entityPropertyKeySchema) rawKey: string, @ApiQuery(empty) query: unknown,
    @ApiBody(entityPropertyValueSchema) body: unknown, @Res({passthrough: true}) res: Response) {
    parse(empty, query);
    const {status, property} = await this.properties.issue(req.actor, key, true,
      (tx, entity) => this.properties.put(tx, entity, req.actor, propertyKey(rawKey), body));
    res.status(status);
    return property;
  }

  @Delete(':propertyKey')
  @UnscopedParams('propertyKey')
  @Require(issueEdit, 'issueKey')
  @HttpCode(204)
  remove(@Req() req: ActorRequest, @ApiParam('issueKey', issueKeySchema) key: string,
    @ApiParam('propertyKey', entityPropertyKeySchema) rawKey: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.properties.issue(req.actor, key, true, (tx, entity) =>
      this.properties.remove(tx, entity, req.actor, propertyKey(rawKey)));
  }
}

const restPropertyKeys = z.object({
  keys:entityPropertyKeyResponseSchema.extend({self:z.string()}).array(),
  nextPageToken:z.string().optional(),
}).strict();

@RestV3('issue/:issueIdOrKey/properties')
@Require('issue.view','issueIdOrKey')
@IssueScopeErrors()
export class RestIssuePropertiesController {
  constructor(@Inject(EntityProperties) private readonly properties:EntityProperties) {}

  @Get()
  @Header('Cache-Control','private, no-store')
  @ApiResponse(restPropertyKeys)
  async list(@Req() req:ActorRequest,@ApiQuery(restPageQuery) query:unknown) {
    const id = req.scope!.issueId!;
    const input = restPageInput(parse(restPageQuery,query));
    const {items,nextCursor} = await this.properties.issue(req.actor,{id},false,(tx,entity)=>this.properties.list(tx,entity,input));
    return {keys:items.map(({key})=>({key,self:'/rest/api/3/issue/'+id+'/properties/'+encodeURIComponent(key)})),
      ...(nextCursor && {nextPageToken:nextCursor})};
  }

  @Get(':propertyKey')
  @UnscopedParams('propertyKey')
  @Header('Cache-Control','private, no-store')
  @ApiResponse(entityPropertyResponseSchema)
  read(@Req() req:ActorRequest,@ApiParam('propertyKey',entityPropertyKeySchema) key:string,@ApiQuery(emptyRestQuery) query:unknown) {
    parse(emptyRestQuery,query);
    const target = propertyKey(key);
    return this.properties.issue(req.actor,{id:req.scope!.issueId!},false,(tx,entity)=>this.properties.read(tx,entity,target));
  }

  @Put(':propertyKey')
  @UnscopedParams('propertyKey')
  @Require(issueEdit,'issueIdOrKey')
  @ApiResponse(entityPropertyResponseSchema)
  @ApiAdditionalResponse({status:201,schema:entityPropertyResponseSchema},409)
  async put(@Req() req:ActorRequest,@ApiParam('propertyKey',entityPropertyKeySchema) key:string,@ApiQuery(emptyRestQuery) query:unknown,
    @ApiJsonValueBody(entityPropertyValueSchema) body:unknown,@Res({passthrough:true}) res:Response) {
    parse(emptyRestQuery,query);
    const target = propertyKey(key);
    const {status,property} = await this.properties.issue(req.actor,{id:req.scope!.issueId!},true,
      (tx,entity)=>this.properties.putDecoded(tx,entity,req.actor,target,body));
    res.status(status);
    return property;
  }

  @Delete(':propertyKey')
  @UnscopedParams('propertyKey')
  @Require(issueEdit,'issueIdOrKey')
  @HttpCode(204)
  remove(@Req() req:ActorRequest,@ApiParam('propertyKey',entityPropertyKeySchema) key:string,@ApiQuery(emptyRestQuery) query:unknown) {
    parse(emptyRestQuery,query);
    const target = propertyKey(key);
    return this.properties.issue(req.actor,{id:req.scope!.issueId!},true,(tx,entity)=>this.properties.remove(tx,entity,req.actor,target));
  }
}

@Controller('projects/:projectId/properties')
@Require('project.view', 'projectId')
export class ProjectPropertiesController {
  constructor(@Inject(EntityProperties) private readonly properties: EntityProperties) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiResponse(keyPage)
  list(@Req() req: ActorRequest, @ApiParam('projectId', idSchema) id: string, @ApiQuery(pageSchema) query: unknown) {
    return this.properties.project(req.actor, id, false, (tx, entity) => this.properties.list(tx, entity, query));
  }

  @Get(':propertyKey')
  @UnscopedParams('propertyKey')
  @Header('Cache-Control', 'no-store')
  @ApiResponse(entityPropertyResponseSchema)
  read(@Req() req: ActorRequest, @ApiParam('projectId', idSchema) id: string,
    @ApiParam('propertyKey', entityPropertyKeySchema) rawKey: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.properties.project(req.actor, id, false, (tx, entity) => this.properties.read(tx, entity, propertyKey(rawKey)));
  }

  @Put(':propertyKey')
  @UnscopedParams('propertyKey')
  @Require(projectEdit, 'projectId')
  @ApiAdditionalResponse(201)
  @ApiResponse(entityPropertyResponseSchema)
  async put(@Req() req: ActorRequest, @ApiParam('projectId', idSchema) id: string,
    @ApiParam('propertyKey', entityPropertyKeySchema) rawKey: string, @ApiQuery(empty) query: unknown,
    @ApiBody(entityPropertyValueSchema) body: unknown, @Res({passthrough: true}) res: Response) {
    parse(empty, query);
    const {status, property} = await this.properties.project(req.actor, id, true,
      (tx, entity) => this.properties.put(tx, entity, req.actor, propertyKey(rawKey), body));
    res.status(status);
    return property;
  }

  @Delete(':propertyKey')
  @UnscopedParams('propertyKey')
  @Require(projectEdit, 'projectId')
  @HttpCode(204)
  remove(@Req() req: ActorRequest, @ApiParam('projectId', idSchema) id: string,
    @ApiParam('propertyKey', entityPropertyKeySchema) rawKey: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.properties.project(req.actor, id, true, (tx, entity) =>
      this.properties.remove(tx, entity, req.actor, propertyKey(rawKey)));
  }
}

const userId = taskcupPipeline(idSchema.transform((id) => id.toLowerCase()));

@Controller('users/:userId/properties')
@Require(self)
export class UserPropertiesController {
  constructor(@Inject(EntityProperties) private readonly properties: EntityProperties) {}

  @Get()
  @UnscopedParams('userId')
  @Header('Cache-Control', 'no-store')
  @ApiResponse(keyPage)
  list(@Req() req: ActorRequest, @ApiParam('userId', userId) id: string, @ApiQuery(pageSchema) query: unknown) {
    return this.properties.user(req.actor, parse(userId, id), false, (tx, entity) => this.properties.list(tx, entity, query));
  }

  @Get(':propertyKey')
  @UnscopedParams('userId', 'propertyKey')
  @Header('Cache-Control', 'no-store')
  @ApiResponse(entityPropertyResponseSchema)
  read(@Req() req: ActorRequest, @ApiParam('userId', userId) id: string,
    @ApiParam('propertyKey', entityPropertyKeySchema) rawKey: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.properties.user(req.actor, parse(userId, id), false, (tx, entity) => this.properties.read(tx, entity, propertyKey(rawKey)));
  }

  @Put(':propertyKey')
  @UnscopedParams('userId', 'propertyKey')
  @Require(userEdit)
  @ApiAdditionalResponse(201)
  @ApiResponse(entityPropertyResponseSchema)
  async put(@Req() req: ActorRequest, @ApiParam('userId', userId) id: string,
    @ApiParam('propertyKey', entityPropertyKeySchema) rawKey: string, @ApiQuery(empty) query: unknown,
    @ApiBody(entityPropertyValueSchema) body: unknown, @Res({passthrough: true}) res: Response) {
    parse(empty, query);
    const {status, property} = await this.properties.user(req.actor, parse(userId, id), true,
      (tx, entity) => this.properties.put(tx, entity, req.actor, propertyKey(rawKey), body));
    res.status(status);
    return property;
  }

  @Delete(':propertyKey')
  @UnscopedParams('userId', 'propertyKey')
  @Require(userEdit)
  @HttpCode(204)
  remove(@Req() req: ActorRequest, @ApiParam('userId', userId) id: string,
    @ApiParam('propertyKey', entityPropertyKeySchema) rawKey: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.properties.user(req.actor, parse(userId, id), true, (tx, entity) =>
      this.properties.remove(tx, entity, req.actor, propertyKey(rawKey)));
  }
}

@Controller('plugins/properties')
@Require('plugins.storage.read')
export class AppPropertiesController {
  constructor(@Inject(EntityProperties) private readonly properties: EntityProperties) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiResponse(keyPage)
  list(@Req() req: ActorRequest, @ApiQuery(pageSchema) query: unknown) {
    return this.properties.app(req.actor, false, (tx, entity) => this.properties.list(tx, entity, query));
  }

  @Get(':propertyKey')
  @UnscopedParams('propertyKey')
  @Header('Cache-Control', 'no-store')
  @ApiResponse(entityPropertyResponseSchema)
  read(@Req() req: ActorRequest, @ApiParam('propertyKey', entityPropertyKeySchema) rawKey: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.properties.app(req.actor, false, (tx, entity) => this.properties.read(tx, entity, propertyKey(rawKey)));
  }

  @Put(':propertyKey')
  @UnscopedParams('propertyKey')
  @Require('plugins.storage.write')
  @ApiAdditionalResponse(201)
  @ApiResponse(entityPropertyResponseSchema)
  async put(@Req() req: ActorRequest, @ApiParam('propertyKey', entityPropertyKeySchema) rawKey: string, @ApiQuery(empty) query: unknown,
    @ApiBody(entityPropertyValueSchema) body: unknown, @Res({passthrough: true}) res: Response) {
    parse(empty, query);
    const {status, property} = await this.properties.app(req.actor, true,
      (tx, entity) => this.properties.put(tx, entity, req.actor, propertyKey(rawKey), body));
    res.status(status);
    return property;
  }

  @Delete(':propertyKey')
  @UnscopedParams('propertyKey')
  @Require('plugins.storage.write')
  @HttpCode(204)
  remove(@Req() req: ActorRequest, @ApiParam('propertyKey', entityPropertyKeySchema) rawKey: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.properties.app(req.actor, true, (tx, entity) => this.properties.remove(tx, entity, req.actor, propertyKey(rawKey)));
  }
}
