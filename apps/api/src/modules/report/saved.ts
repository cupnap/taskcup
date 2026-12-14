import {Catch, Controller, Delete, Get, HttpCode, Inject, Injectable, Patch, Post, Req, UseFilters, type ArgumentsHost} from '@nestjs/common';
import {
  idSchema, pageResultSchema, pageSchema, savedReportCreateSchema, savedReportDataSchema, savedReportDeleteSchema,
  savedReportSchema, savedReportSummarySchema, savedReportUpdateSchema,
  type Actor, type SavedReport, type SavedReportInput, type SavedReportSummary, type SavedReportUpdate,
} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {AccessService, ApiError, ApiFilter, Database, parse, Require, UnscopedParams, type ActorRequest} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {byName, queryPage} from '../../core/pagination';
import {requireLiveMutationToken} from '../../core/token-admission';
import {
  ClientSignal, lockStoredQueryFields, possibleStoredFieldReferences, QueryBusyFilter, QueryService,
  registerStoredQueryDependencies, SavedFilters,
} from '../query';
import {readSavedWidgets, validateSavedWidgets} from './saved-data';

const empty = z.object({}).strict();
const missing = () => new ApiError(404,'NOT_FOUND','Resource not found');
const stale = () => new ApiError(409,'CONFLICT','Report changed. Reload and try again');
const fields = 'id,name,revision,owner_id AS "ownerId",layout';

@Injectable()
export class SavedReports {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(QueryService) private readonly search: QueryService,
    @Inject(SavedFilters) private readonly filters: SavedFilters,
  ) {}

  list(actor: Actor, projectId: string, page: z.output<typeof pageSchema>) {
    return this.db.transaction(async ({client}) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await this.access.requireProject(actor,'report.view',projectId,client,undefined,'read');
      return queryPage<SavedReportSummary>(this.db,{
        sql:'SELECT id,name,revision FROM report_saved WHERE project_id=$1',
        values:[projectId],cursorContext:'project-saved-reports/'+projectId.toLowerCase(),
      },page,byName,client);
    });
  }

  private async find(client: Pick<PoolClient, 'query'>, projectId: string, id: string, lock = false) {
    const {rows:[report]} = await client.query<SavedReport>(
      `SELECT ${fields} FROM report_saved WHERE project_id=$1 AND id=$2`+(lock ? ' FOR UPDATE' : ''),
      [projectId,id],
    );
    if (!report) throw missing();
    return report;
  }

  get(actor: Actor, projectId: string, id: string) {
    return this.db.transaction(async ({client}) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await this.access.requireProject(actor,'report.manage',projectId,client,undefined,'read');
      return this.find(client,projectId,id);
    });
  }

  private validate(actor: Actor, projectId: string, {widgets}: SavedReportInput['layout'],
    current?: Pick<SavedReport,'id' | 'revision'>,
  ) {
    return this.search.matchSnapshot(actor,async (client,prepare,bindings) => {
      await this.access.requireProject(actor,'report.manage',projectId,client,undefined,'read');
      const previous = current ? await this.find(client,projectId,current.id) : undefined;
      if (current && previous?.revision !== current.revision) throw stale();
      return validateSavedWidgets(client,actor,projectId,this.filters,prepare,bindings,widgets,previous?.layout.widgets);
    });
  }

  private async authorizeMutation(client: PoolClient, actor: Actor, projectId: string) {
    await this.access.lockPermissionChanges(client,'shared');
    await requireLiveMutationToken(client,actor,projectId);
    await this.access.requireProject(actor,'report.manage',projectId,client,undefined,'write');
  }

  async create(actor: Actor, projectId: string, input: SavedReportInput) {
    const {fields:dimensions,bindings} = await this.validate(actor,projectId,input.layout);
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.authorizeMutation(client,actor,projectId);
      await lockStoredQueryFields(client,bindings,dimensions);
      // Only report creation for this project waits on this lock.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('taskcup.saved-reports/' || $1::uuid::text,0))",[projectId]);
      const {rows:[row]} = await client.query<{count:number}>(
        'SELECT count(*)::int FROM report_saved WHERE project_id=$1',[projectId],
      );
      if (row!.count >= 5) throw new ApiError(409,'CONFLICT','A project can have up to five custom reports');
      const {rows:[report]} = await client.query<SavedReport>(
        `INSERT INTO report_saved(project_id,owner_id,name,layout) VALUES ($1,$2,$3,$4) RETURNING ${fields}`,
        [projectId,actor.id,input.name,JSON.stringify(input.layout)],
      );
      tx.publish({type:'report.saved.changed',payload:{projectId,reportId:report!.id,actorId:actor.id,operation:'created'}});
      return report!;
    });
  }

  async update(actor: Actor, projectId: string, id: string, input: SavedReportUpdate) {
    const {fields:dimensions,bindings} = await this.validate(actor,projectId,input.layout,{id,revision:input.revision});
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.authorizeMutation(client,actor,projectId);
      const current = await this.find(client,projectId,id,true);
      if (current.revision !== input.revision) throw stale();
      await lockStoredQueryFields(client,bindings,dimensions);
      const {rows:[report]} = await client.query<SavedReport>(
        `UPDATE report_saved SET name=$3,layout=$4,revision=revision+1 WHERE project_id=$1 AND id=$2 RETURNING ${fields}`,
        [projectId,id,input.name,JSON.stringify(input.layout)],
      );
      tx.publish({type:'report.saved.changed',payload:{projectId,reportId:report!.id,actorId:actor.id,operation:'updated'}});
      return report!;
    });
  }

  delete(actor: Actor, projectId: string, id: string, revision: number) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.authorizeMutation(client,actor,projectId);
      const current = await this.find(client,projectId,id,true);
      if (current.revision !== revision) throw stale();
      await client.query('DELETE FROM report_saved WHERE project_id=$1 AND id=$2',[projectId,id]);
      tx.publish({type:'report.saved.changed',payload:{projectId,reportId:current.id,actorId:actor.id,operation:'deleted'}});
      return {id:current.id};
    });
  }

  data(actor: Actor, projectId: string, id: string, signal: AbortSignal) {
    return this.search.matchSnapshot(actor,async (client,prepare) => {
      await this.access.requireProject(actor,'report.view',projectId,client,undefined,'read');
      const report = await this.find(client,projectId,id);
      return readSavedWidgets(this.db,client,actor,projectId,this.access,this.filters,prepare,report);
    },signal);
  }
}

@Catch(ApiError)
class SavedReportErrors extends ApiFilter {
  catch(error: ApiError, host: ArgumentsHost) {
    super.catch(error.getStatus() === 404 ? missing() : error,host);
  }
}

@UseFilters(SavedReportErrors, QueryBusyFilter)
@Require('report.view','projectId')
@Controller('projects/:projectId/reports/saved')
export class SavedReportsController {
  constructor(@Inject(SavedReports) private readonly reports: SavedReports) {}

  @Get()
  @ApiResponse(pageResultSchema(savedReportSummarySchema))
  list(@Req() req: ActorRequest, @ApiParam('projectId',idSchema) projectId: string, @ApiQuery(pageSchema) query: unknown) {
    return this.reports.list(req.actor,projectId,parse(pageSchema,query));
  }

  @Post()
  @Require('report.manage','projectId')
  @ApiResponse(savedReportSchema)
  @ApiAdditionalResponse(409)
  create(@Req() req: ActorRequest, @ApiParam('projectId',idSchema) projectId: string,
    @ApiQuery(empty) query: unknown, @ApiBody(savedReportCreateSchema) body: unknown) {
    parse(empty,query);
    return this.reports.create(req.actor,projectId,parse(savedReportCreateSchema,body));
  }

  @Get(':reportId')
  @Require('report.manage','projectId')
  @UnscopedParams('reportId')
  @ApiResponse(savedReportSchema)
  get(@Req() req: ActorRequest, @ApiParam('projectId',idSchema) projectId: string,
    @ApiParam('reportId',idSchema) id: string, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.reports.get(req.actor,projectId,parse(idSchema,id));
  }

  @Patch(':reportId')
  @Require('report.manage','projectId')
  @UnscopedParams('reportId')
  @ApiResponse(savedReportSchema)
  @ApiAdditionalResponse(409)
  update(@Req() req: ActorRequest, @ApiParam('projectId',idSchema) projectId: string,
    @ApiParam('reportId',idSchema) id: string, @ApiQuery(empty) query: unknown, @ApiBody(savedReportUpdateSchema) body: unknown) {
    parse(empty,query);
    return this.reports.update(req.actor,projectId,parse(idSchema,id),parse(savedReportUpdateSchema,body));
  }

  @Delete(':reportId')
  @HttpCode(204)
  @Require('report.manage','projectId')
  @UnscopedParams('reportId')
  @ApiAdditionalResponse(409)
  async delete(@Req() req: ActorRequest, @ApiParam('projectId',idSchema) projectId: string,
    @ApiParam('reportId',idSchema) id: string, @ApiQuery(empty) query: unknown, @ApiBody(savedReportDeleteSchema) body: unknown) {
    parse(empty,query);
    await this.reports.delete(req.actor,projectId,parse(idSchema,id),parse(savedReportDeleteSchema,body).revision);
  }

  @Get(':reportId/data')
  @UnscopedParams('reportId')
  @ApiResponse(savedReportDataSchema)
  data(@Req() req: ActorRequest, @ApiParam('projectId',idSchema) projectId: string,
    @ApiParam('reportId',idSchema) id: string, @ApiQuery(empty) query: unknown, @ClientSignal() signal: AbortSignal) {
    parse(empty,query);
    return this.reports.data(req.actor,projectId,parse(idSchema,id),signal);
  }
}

registerStoredQueryDependencies('report-widget',({access,actor,bind,read}) => {
  const projects = access.accessibleProjects(actor,'report.manage','read');
  const projectSql = bind(projects.sql,projects.values);
  return read(`SELECT widget->>'id' AS id,widget->>'name' AS name,r.id AS "containerId",r.name AS "containerName",
    r.project_id AS "projectId",r.project_id IN (SELECT id FROM (${projectSql}) projects) AS readable,
    ARRAY[widget#>>'{source,q}'] AS queries,
    ARRAY(SELECT field FROM unnest(ARRAY[widget->>'field',widget->>'first',widget->>'second']) field
      WHERE field IS NOT NULL) AS columns,
    CASE WHEN widget#>>'{source,kind}'='filter' THEN widget#>>'{source,id}' END AS "filterId"
    FROM report_saved r CROSS JOIN LATERAL jsonb_array_elements(r.layout->'widgets') widget
    WHERE ${possibleStoredFieldReferences("widget#>>'{source,q}'")} OR widget ?| ARRAY['field','first','second']
      OR widget#>>'{source,kind}'='filter'`);
});
