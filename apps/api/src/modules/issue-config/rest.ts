import {Get, Inject, Req, Res} from '@nestjs/common';
import {taskcupPipeline, taskcupNumber,idSchema, type Actor} from '@taskcup/shared';
import type {Response} from 'express';
import {z} from 'zod';
import {AccessService, Database, Require, UnscopedParams, parse, type ActorRequest} from '../../core';
import {ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {byName, queryPage} from '../../core/pagination';
import {emptyRestQuery, restItems, restNotFound, restPageInput, restPageQuery, RestProjectScopeErrors, RestV3} from '../../core/rest-api';
import {readScheme, selectWorkflow} from '../workflow';
import {catalogueSql} from './catalogue';

const id = taskcupPipeline(idSchema.transform(value=>value.toLowerCase()));
const named = z.object({id:idSchema,name:z.string()}).strict();
const catalogueEntry = named.extend({description:z.string()});
const status = named.extend({statusCategory:z.object({
  id:taskcupNumber().int(), key:z.string(), name:z.string(), colorName:z.string(),
}).strict()});
const statusGroups = {
  todo:{id:2,key:'new',name:'To Do',colorName:'blue-gray'},
  in_progress:{id:4,key:'indeterminate',name:'In Progress',colorName:'yellow'},
  done:{id:3,key:'done',name:'Done',colorName:'green'},
} satisfies Record<'todo'|'in_progress'|'done',z.infer<typeof status>['statusCategory']>;
const workType = named.extend({description:z.string(),subtask:z.boolean(),hierarchyLevel:taskcupNumber().int()});
const statusByType = workType.extend({statuses:status.array()});
const categories = z.enum(['priority','resolution']);
type StatusRow = {id:string; name:string; category:keyof typeof statusGroups};
type Source = {sql:string;values?:readonly unknown[]};

const statusDto = ({id,name,category}: StatusRow) => ({id,name,statusCategory:statusGroups[category]});
const typeFields = 'x.id,x.name,x.description,x.subtask,x.hierarchy_level AS "hierarchyLevel"';
const statusFields = 'x.id,x.name,x.category';

@RestV3('')
@Require('account.self')
export class RestMetadata {
  constructor(@Inject(Database) private readonly db: Database,@Inject(AccessService) private readonly access: AccessService) {}

  private system(category: z.infer<typeof categories>): Source {
    const sql = catalogueSql(category === 'priority' ? 'priorities' : 'resolutions');
    return {sql:'SELECT id,name,description FROM (' + sql + ') metadata'};
  }

  private visible(actor: Actor, resource: 'status'|'issuetype'): Source {
    const project = this.access.accessibleProjects(actor,'project.view','read');
    const table = resource === 'status' ? 'issue_statuses' : 'issue_types';
    const fields = resource === 'status' ? statusFields : typeFields;
    const current = resource === 'status' ? 'NOT x.retiring' : 'x.available';
    return {sql:`SELECT ${fields} FROM (${project.sql}) p JOIN ${table} x ON x.project_id=p.id WHERE ${current}`, values:project.values};
  }

  private async list<T extends {id:string;name:string}>(source: Source, query: unknown, response: Response) {
    const page = parse(restPageQuery,query);
    const result = await queryPage<T>(this.db,source,restPageInput(page),byName);
    return restItems(result,response);
  }

  private async get<T extends object>(source: Source, id: string, query: unknown) {
    parse(emptyRestQuery,query);
    const values = source.values ?? [];
    const {rows:[row]} = await this.db.pool.query<T>(
      'SELECT * FROM (' + source.sql + ') metadata WHERE id=$' + (values.length + 1), [...values,id],
    );
    if (!row) throw restNotFound();
    return row;
  }

  @Get(['priority','resolution'])
  @ApiResponse(catalogueEntry.array())
  catalogue(@Req() req: ActorRequest,@ApiQuery(restPageQuery) query: unknown,@Res({passthrough:true}) response: Response) {
    const category = parse(categories,req.path.split('/').filter(Boolean).at(-1)?.toLowerCase());
    return this.list<z.infer<typeof catalogueEntry>>(this.system(category),query,response);
  }

  @Get(['priority/:catalogueId','resolution/:catalogueId'])
  @UnscopedParams('catalogueId')
  @ApiResponse(catalogueEntry)
  catalogueItem(@Req() req: ActorRequest,@ApiParam('catalogueId',id) item: string,@ApiQuery(emptyRestQuery) query: unknown) {
    const category = parse(categories,req.path.split('/').filter(Boolean).at(-2)?.toLowerCase());
    return this.get<z.infer<typeof catalogueEntry>>(this.system(category),parse(id,item),query);
  }

  @Get('status')
  @ApiResponse(status.array())
  async statuses(@Req() req: ActorRequest,@ApiQuery(restPageQuery) query: unknown,@Res({passthrough:true}) response: Response) {
    return (await this.list<StatusRow>(this.visible(req.actor,'status'),query,response)).map(statusDto);
  }

  @Get('status/:statusId')
  @UnscopedParams('statusId')
  @ApiResponse(status)
  async status(@Req() req: ActorRequest,@ApiParam('statusId',id) item: string,@ApiQuery(emptyRestQuery) query: unknown) {
    return statusDto(await this.get<StatusRow>(this.visible(req.actor,'status'),parse(id,item),query));
  }

  @Get('statuscategory')
  @ApiResponse(status.shape.statusCategory.array())
  statusCategories(@ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    return Object.values(statusGroups);
  }

  @Get('issuetype')
  @ApiResponse(workType.array())
  types(@Req() req: ActorRequest,@ApiQuery(restPageQuery) query: unknown,@Res({passthrough:true}) response: Response) {
    return this.list<z.infer<typeof workType>>(this.visible(req.actor,'issuetype'),query,response);
  }

  @Get('issuetype/:typeId')
  @UnscopedParams('typeId')
  @ApiResponse(workType)
  type(@Req() req: ActorRequest,@ApiParam('typeId',id) item: string,@ApiQuery(emptyRestQuery) query: unknown) {
    return this.get<z.infer<typeof workType>>(this.visible(req.actor,'issuetype'),parse(id,item),query);
  }
}

@RestV3('project/:projectIdOrKey/statuses')
@RestProjectScopeErrors()
export class RestProjectStatuses {
  constructor(@Inject(Database) private readonly db: Database) {}

  @Get()
  @Require('project.view','projectIdOrKey')
  @ApiResponse(statusByType.array())
  async statuses(@Req() req: ActorRequest,@ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    const projectId = req.scope!.projectId!;
    const {live,types} = await this.db.transaction(async ({client}) => {
      const {live} = await readScheme(client,projectId,'share');
      const {rows:types} = await client.query<z.infer<typeof workType>>(
        'SELECT ' + typeFields + ' FROM issue_types x WHERE project_id=$1 AND available ORDER BY position,id', [projectId],
      );
      return {live,types};
    });
    const statuses = new Map(live.statuses.map(state=>[state.id,statusDto(state)]));
    return types.map(type=>({
      ...type,statuses:selectWorkflow(live,type.id).statusIds.flatMap(statusId=>statuses.get(statusId) ?? []),
    }));
  }
}
