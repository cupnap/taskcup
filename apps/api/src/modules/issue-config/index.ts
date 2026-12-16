import type {AppLocale} from '@taskcup/shared';
import {Controller, Delete, Get, Header, HttpCode, Inject, Module, Patch, Post, Put, Req, Res} from '@nestjs/common';
import {taskcupPipeline, taskcupUnion,taskcupNumber,
  idSchema, issueConfigEntrySchema, issueConfigKindSchema, issueConfigLinkBaseInput, issueConfigLinkInput, issueConfigPriorityInput,
  issueConfigMigrationRefSchema, issueConfigMigrationSchema, issueConfigProjectSchema, issueConfigProjectUpdateSchema, issueConfigResolutionInput, issueConfigSchemeInput,
  issueConfigTypeInput, pageResultSchema, pageSchema, type Action, type Actor, type IssueConfigEntry,
  type IssueConfigKind,
} from '@taskcup/shared';
import {z} from 'zod';
import type {Response} from 'express';
import {AccessService, ApiError, Database, Require, UnscopedParams, parse, wakeWorkOnCommit, type ActorRequest, type Transaction} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {lockIssueConfiguration, lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {queryPage} from '../../core/pagination';
import {featureModule as IssuesModule} from '../issues';
import {catalogueSql, isScheme, lockCatalogueEntry, retireCatalogue, saveCatalogue, unknownEntry} from './catalogue';
import {retireWithReplacement} from './catalogue-retirement';
import {retireLinkType} from './link-retirement';
import {replaceRetiredResolution} from './resolution-retirement';
import {assignSchemes, readProjectConfig, removeScheme, saveScheme, schemeSql} from './schemes';
import {checkMigrationResources} from './migration-plan';
import {IssueConfigMigrationWorker} from './migration-worker';
import {catalogueUsage, catalogueUsageSchema, projectUsageSchema, schemeUsage} from './usage';
import './link-query';
import './resolution-query';
import {RestMetadata, RestProjectStatuses} from './rest';

const id = taskcupPipeline(idSchema.transform(value => value.toLowerCase()));
const empty = z.object({}).strict();
const version = taskcupNumber().int().min(1).max(2_147_483_646);
const patch = z.object({version}).passthrough();
const deletion = z.object({
  version: taskcupPipeline(taskcupPipeline(z.string().regex(/^[0-9]{1,10}$/).transform(Number)).pipe(version)).optional(),
  replacementId: id.optional(),
  removeLinks: z.literal('true').optional(),
}).strict();
const form = taskcupUnion([
  issueConfigTypeInput, issueConfigPriorityInput, issueConfigResolutionInput, issueConfigLinkInput, issueConfigSchemeInput,
]);
const patchForm = taskcupUnion([
  issueConfigTypeInput.extend({version}),
  issueConfigPriorityInput.extend({version}),
  issueConfigResolutionInput.extend({version}),
  issueConfigLinkBaseInput.extend({version}),
  issueConfigSchemeInput.extend({version}),
]);

export class IssueConfiguration {
  constructor(private readonly db: Database, private readonly access: AccessService) {}

  async mutate<T>(actor: Actor, action: Action, change: (tx: Transaction) => Promise<T>, projectId?: string) {
    try {
      return await this.db.transaction(async tx => {
        if (!await this.access.can(actor, action, {}, tx.client))
          throw new ApiError(403, 'FORBIDDEN', 'Permission denied');
        await lockIssueConfiguration(tx.client, projectId ? 'read' : 'write');
        if (projectId) {
          await lockProjectIssueConfiguration(tx.client, projectId, 'write');
          await this.access.lockProjectArchive(tx.client, projectId);
          if (await this.access.isProjectArchived(projectId, tx.client))
            throw new ApiError(409, 'PROJECT_ARCHIVED', 'Project is archived and read-only');
        }
        return change(tx);
      });
    } catch (error) {
      if (typeof error === 'object' && error && 'code' in error && error.code === '23505')
        throw new ApiError(409, 'CONFLICT', 'An issue configuration entry already uses this name');
      throw error;
    }
  }

  list(kind: IssueConfigKind, query: z.output<typeof pageSchema>) {
    const sql = isScheme(kind) ? schemeSql(kind) : catalogueSql(kind);
    const keys = kind === 'types' || kind === 'priorities' || kind === 'resolutions'
      ? [{column: 'position' as const}] : [{column: 'name' as const}];
    return queryPage<IssueConfigEntry & {position?: number}>(this.db, {sql}, query, {keys, id: {column: 'id'}});
  }

  async get(kind: IssueConfigKind, entryId: string) {
    const sql = isScheme(kind) ? schemeSql(kind) + ' AND s.id=$1' : catalogueSql(kind) + ' AND id=$1';
    const {rows: [entry]} = await this.db.pool.query<IssueConfigEntry>(sql, [entryId]);
    if (!entry) throw unknownEntry();
    return entry;
  }

  save(actor: Actor, kind: IssueConfigKind, body: unknown, id?: string, version?: number) {
    return this.mutate(actor, 'issue-config.manage', async tx => {
      if (id) await checkMigrationResources(tx.client, {values: [id]});
      if (isScheme(kind)) return saveScheme(tx, actor, kind, body, id, version);
      const entry = await saveCatalogue(tx.client, kind, body, id, version);
      tx.publish({type: 'issue-config.catalogue.changed', payload: {
        actorId: actor.id, configurationId: entry.id, kind, operation: id ? 'updated' : 'created',
      }});
      return entry;
    });
  }

  remove(actor: Actor, kind: IssueConfigKind, id: string, options: z.output<typeof deletion>) {
    const {version, replacementId, removeLinks} = options;
    if ((removeLinks && (kind !== 'link-types' || replacementId)) || (replacementId && isScheme(kind)))
      throw new ApiError(400, 'INVALID_INPUT', 'Choose one removal action supported by this catalogue');
    return this.mutate(actor, 'issue-config.manage', async tx => {
      await checkMigrationResources(tx.client, {values: replacementId ? [id, replacementId] : [id]});
      if (replacementId && (kind === 'types' || kind === 'priorities'))
        return retireWithReplacement(tx, actor, kind, id, replacementId, version);
      if (replacementId && kind === 'resolutions')
        return replaceRetiredResolution(tx, actor, id, replacementId, version);
      if (kind === 'link-types' && (replacementId || removeLinks)) {
        await lockCatalogueEntry(tx.client, kind, id, version);
        return retireLinkType(tx, actor, id, replacementId, !!removeLinks);
      }
      if (isScheme(kind)) await removeScheme(tx.client, kind, id, version);
      else await retireCatalogue(tx.client, kind, id, version);
      tx.publish({type: 'issue-config.catalogue.changed', payload: {
        actorId: actor.id, configurationId: id, kind, operation: 'deleted',
      }});
    });
  }

  async assign(actor: Actor, projectId: string, input: z.output<typeof issueConfigProjectUpdateSchema>) {
    const {projectId: _auditProjectId, ...configuration} = await this.mutate(actor, 'issue-config.project.assign', async tx => ({
      ...await assignSchemes(tx, actor, projectId, input), projectId,
    }), projectId);
    return configuration;
  }

  catalogueUsage(actor: Actor, kind: IssueConfigKind, id: string) {
    return catalogueUsage(this.db.pool, this.access, actor, kind, id);
  }

  schemeUsage(actor: Actor, project: string) {
    return schemeUsage(this.db.pool, this.access, actor, project);
  }

  project(id: string, locale?: AppLocale) {
    return readProjectConfig(this.db.pool, id, locale);
  }
}

@Controller('admin/issue-config/migrations')
@Require('issue-config.manage')
class MigrationController {
  constructor(@Inject(Database) private readonly db: Database) {}

  @Get(':migrationId')
  @Header('Cache-Control', 'no-store')
  @UnscopedParams('migrationId')
  @ApiResponse(issueConfigMigrationSchema)
  async get(@ApiParam('migrationId', id) migrationId: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    const {rows: [job]} = await this.db.pool.query(
      'SELECT id,state,processed,total,error_code AS "errorCode" FROM issue_config_migrations WHERE id=$1',
      [parse(id, migrationId)],
    );
    if (!job) throw unknownEntry();
    return job;
  }

  @Post(':migrationId/retry')
  @UnscopedParams('migrationId')
  @HttpCode(204)
  async retry(@ApiParam('migrationId', id) migrationId: unknown, @ApiBody(empty) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, body);
    parse(empty, query);
    await this.db.transaction(async ({client}) => {
      const key = parse(id, migrationId);
      const {rows: [job]} = await client.query<{state: string}>(
        'SELECT state FROM issue_config_migrations WHERE id=$1 FOR UPDATE', [key],
      );
      if (!job) throw unknownEntry();
      if (job.state !== 'failed') throw new ApiError(409, 'ISSUE_CONFIG_MIGRATING', 'Only a failed migration can be retried');
      await client.query(
        "UPDATE issue_config_migrations SET state='queued',attempts=0,error_code=NULL,ready_at=now() WHERE id=$1", [key],
      );
      wakeWorkOnCommit(client, 'issue_config_migrations');
    });
  }
}

@Controller('admin/issue-config/:kind')
@Require('issue-config.manage')
class CatalogueController {
  constructor(@Inject(IssueConfiguration) private readonly service: IssueConfiguration) {}

  @Get()
  @UnscopedParams('kind')
  @ApiResponse(pageResultSchema(issueConfigEntrySchema))
  list(@ApiParam('kind', issueConfigKindSchema) kind: unknown, @ApiQuery(pageSchema) query: unknown) {
    return this.service.list(parse(issueConfigKindSchema, kind), parse(pageSchema, query));
  }

  @Get(':entryId')
  @UnscopedParams('kind', 'entryId')
  @ApiResponse(issueConfigEntrySchema)
  get(@ApiParam('kind', issueConfigKindSchema) kind: unknown, @ApiParam('entryId', id) entryId: unknown,
    @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.service.get(parse(issueConfigKindSchema, kind), parse(id, entryId));
  }

  @Get(':entryId/usage')
  @Header('Cache-Control', 'no-store')
  @UnscopedParams('kind', 'entryId')
  @ApiResponse(catalogueUsageSchema)
  usage(@Req() req: ActorRequest, @ApiParam('kind', issueConfigKindSchema) kind: unknown,
    @ApiParam('entryId', id) entryId: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.service.catalogueUsage(req.actor, parse(issueConfigKindSchema, kind), parse(id, entryId));
  }

  @Post()
  @UnscopedParams('kind')
  @ApiResponse(issueConfigEntrySchema)
  create(@Req() req: ActorRequest, @ApiParam('kind', issueConfigKindSchema) kind: unknown,
    @ApiBody(form) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.service.save(req.actor, parse(issueConfigKindSchema, kind), body);
  }

  @Patch(':entryId')
  @UnscopedParams('kind', 'entryId')
  @ApiResponse(issueConfigEntrySchema)
  update(@Req() req: ActorRequest, @ApiParam('kind', issueConfigKindSchema) kind: unknown,
    @ApiParam('entryId', id) entryId: unknown, @ApiBody(patchForm) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    const {version, ...input} = parse(patch, body);
    return this.service.save(req.actor, parse(issueConfigKindSchema, kind), input, parse(id, entryId), version);
  }

  @Delete(':entryId')
  @UnscopedParams('kind', 'entryId')
  @HttpCode(202)
  @ApiResponse(issueConfigMigrationRefSchema)
  @ApiAdditionalResponse(204)
  async remove(@Res() res: Response, @Req() req: ActorRequest, @ApiParam('kind', issueConfigKindSchema) kind: unknown,
    @ApiParam('entryId', id) entryId: unknown, @ApiQuery(deletion) query: unknown) {
    const migrationId = await this.service.remove(req.actor, parse(issueConfigKindSchema, kind), parse(id, entryId), parse(deletion, query));
    if (migrationId) res.status(202).json({migrationId});
    else res.status(204).end();
  }
}

@Controller('projects/:projectId/issue-config')
@Require('issue-config.project.manage', 'projectId')
class ProjectConfigurationController {
  constructor(@Inject(IssueConfiguration) private readonly service: IssueConfiguration) {}

  @Get()
  @ApiResponse(issueConfigProjectSchema)
  get(@Req() req: ActorRequest, @ApiParam('projectId', id) project: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.service.project(parse(id, project), req.actor.language);
  }

  @Get('usage')
  @Header('Cache-Control', 'no-store')
  @Require('issue-config.project.assign')
  @UnscopedParams('projectId')
  @ApiResponse(projectUsageSchema)
  usage(@Req() req: ActorRequest, @ApiParam('projectId', id) project: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.service.schemeUsage(req.actor, parse(id, project));
  }

  @Put()
  @Require('issue-config.project.assign')
  @UnscopedParams('projectId')
  @ApiResponse(issueConfigProjectSchema)
  assign(@Req() req: ActorRequest, @ApiParam('projectId', id) project: unknown,
    @ApiBody(issueConfigProjectUpdateSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    const projectId = parse(id, project);
    const input = parse(issueConfigProjectUpdateSchema, body);
    return this.service.assign(req.actor, projectId, input);
  }
}

@Module({
  exports: [IssueConfiguration], imports: [IssuesModule],
  controllers: [RestMetadata, RestProjectStatuses, MigrationController, CatalogueController, ProjectConfigurationController],
  providers: [IssueConfigMigrationWorker, {provide: IssueConfiguration, inject: [Database, AccessService],
    useFactory: (db: Database, access: AccessService) => new IssueConfiguration(db, access)}],
})
export class featureModule {}

export {planTypeMoves, typeBindings} from './schemes';
export {protectCatalogueTypeContexts} from './catalogue';
export {checkMigrationResources, queueMigration} from './migration-plan';
