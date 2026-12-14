import {Delete, Get, Header, HttpCode, Inject, Post, Put, Req, Res} from '@nestjs/common';
import {
  taskcupRecord, urlCheck, componentCreateSchema, componentPageSchema, componentPatchSchema, componentTransferSchema, componentViewSchema,
  createProjectSchema, createVersionBaseSchema, createVersionSchema, entityPropertyKeyResponseSchema, entityPropertyKeySchema, entityPropertyResponseSchema,
  entityPropertyValueSchema, idSchema, optionalWithoutDefault, projectKeySchema, searchPageSchema, updateProjectSchema, updateVersionSchema, versionListSchema,
  versionSchema, versionTransferSchema, type Action, type Project,
} from '@taskcup/shared';
import type {Response} from 'express';
import {z} from 'zod';
import {AccessService, Database, Require, UnscopedParams, anyProject, parse, registerProjectScope, type ActorRequest} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {auditContext} from '../../core/audit';
import {
  emptyRestQuery, jiraPage, jiraPageFields, jiraPageQuery, restItems, restPage, restPageInput, restPageQuery, restPageSchema, restProjectRef, RestProjectScopeErrors, RestV3, restNotFound,
} from '../../core/rest-api';
import {restEntityRef,restExternalIds,restId,restInternalId} from '../../core/rest-ids';
import {siteBaseUrl} from '../../core/site-settings';
import {Components} from '../components';
import {EntityProperties} from '../issue-extras';
import {Projects} from '../projects';
import {ReleaseRead, Releases} from '../releases';

const projectResponse = z.object({
  id:restId,key:projectKeySchema,name:z.string(),description:z.string(),self:z.string().check(urlCheck),
  projectCategory:z.object({id:z.string(),name:z.string()}).strict().nullable(),
  avatarUrls:taskcupRecord(z.string(),z.string()),
  lead:z.object({accountId:idSchema,displayName:z.string()}).strict(),archived:z.boolean(),
}).strict();
const projectCreateBody = createProjectSchema.omit({leadId:true}).extend({leadAccountId:idSchema.optional()});
const projectUpdateBody = createProjectSchema.omit({key:true,leadId:true}).partial()
  .extend({
    description:optionalWithoutDefault(createProjectSchema.shape.description),
    leadAccountId:idSchema.optional(),archived:z.boolean().optional(),
  });
const projectSearchQuery = jiraPageQuery.extend({query:searchPageSchema.shape.q});
const componentQuery = restPageQuery.extend(componentPageSchema.pick({q:true,state:true}).shape);
const versionQuery = restPageQuery.extend(versionListSchema.pick({q:true,status:true}).shape);
const propertyKeys = z.object({
  keys:z.array(entityPropertyKeyResponseSchema.extend({self:z.string().check(urlCheck)})),nextPageToken:z.string().optional(),
}).strict();
const componentCreateBody = componentCreateSchema.extend({project:restProjectRef});
const versionCreateBody = createVersionBaseSchema.extend({
  projectId:restEntityRef.optional(),project:restProjectRef.optional(),
}).strict().refine(value=>Boolean(value.projectId) !== Boolean(value.project), {message:'Specify one project'});
const id = restEntityRef;

type ProjectCatalogueMetadata = {categoryId?:string|null;categoryName?:string|null;avatar?:string|null};
function projectResult(project: Project & ProjectCatalogueMetadata, id:string, baseUrl: string) {
  const {key,name,description,leadId,leadName,archived,categoryId,categoryName,avatar} = project;
  const projectCategory = categoryId && categoryName ? {id:categoryId,name:categoryName} : null;
  const avatarUrls = avatar && /^data:image\/(?:png|jpeg|webp);base64,/.test(avatar) ? Object.fromEntries(
    ['16x16','24x24','32x32','48x48'].map(size=>[size,avatar]),
  ) : {};
  return {id,key,name,description,lead:{accountId:leadId,displayName:leadName},archived,projectCategory,avatarUrls,
    self:baseUrl + '/rest/api/3/project/' + id};
}

async function requireProject(access: AccessService, req: ActorRequest, reference: string, action: Action) {
  const {projectId} = await access.resolveScope('projectIdOrKey',reference);
  await access.requireProject(req.actor,action,projectId,undefined,undefined,'write');
  await access.verifyAdminAction(req.actor,action);
  const audit = auditContext.getStore();
  if (audit) audit.projectId = projectId;
  return projectId;
}

function registerProjectOwnedResource(parameter:string,table:'project_components'|'release_versions') {
  registerProjectScope(parameter, async (value, db) => {
    const internal = await restInternalId(db.pool,table,value);
    const {rows:[row]} = await db.pool.query<{project_id:string}>(
      'SELECT project_id FROM ' + table + ' WHERE id=$1', [internal],
    );
    return row?.project_id ?? null;
  },id);
}
registerProjectOwnedResource('restComponentId','project_components');
registerProjectOwnedResource('restVersionId','release_versions');

const componentResponse = componentViewSchema.extend({id:restId});
const versionResponse = versionSchema.extend({id:restId,projectId:restId});
type ProjectOwned = 'project_components'|'release_versions';

async function publicProjectEntities<T extends {id:string;projectId?:string}>(db:Database,table:ProjectOwned,items:T[]) {
  const [ids,projects] = await Promise.all([
    restExternalIds(db.pool,table,items.map(({id})=>id)),
    restExternalIds(db.pool,'projects',items.flatMap(({projectId})=>projectId ? [projectId] : [])),
  ]);
  return items.flatMap(item=>ids.has(item.id) ? [{
    ...item,id:ids.get(item.id)!,...(item.projectId && {projectId:projects.get(item.projectId)!}),
  }] : []);
}

async function publicProjectEntity<T extends {id:string;projectId?:string}>(db:Database,table:ProjectOwned,item:T) {
  const [result] = await publicProjectEntities(db,table,[item]);
  if (!result) throw restNotFound();
  return result;
}

@RestV3('project')
@RestProjectScopeErrors()
export class RestProjectDirectory {
  constructor(@Inject(Projects) private readonly projects: Projects, @Inject(Database) private readonly db: Database) {}

  @Get('search')
  @Require('project.list')
  @ApiResponse(restPageSchema(projectResponse).extend(jiraPageFields))
  async list(@Req() req: ActorRequest, @ApiQuery(projectSearchQuery) query: unknown) {
    const page = parse(projectSearchQuery,query);
    const result = await this.listPage(req,page);
    return {...restPage(result,page.maxResults),startAt:result.startAt,total:result.total};
  }

  @Get()
  @Require('project.list')
  @ApiResponse(projectResponse.array())
  async listArray(@Req() req: ActorRequest,@ApiQuery(jiraPageQuery) query: unknown,@Res({passthrough:true}) response: Response) {
    return restItems(await this.listPage(req,parse(jiraPageQuery,query)),response);
  }

  private async listPage(req: ActorRequest, page: z.output<typeof projectSearchQuery>) {
    const [result,baseUrl] = await Promise.all([
      jiraPage(this.db,req,page,({count,...input})=>this.projects.list(req.actor,input,'project.view',page.query,count)), siteBaseUrl(this.db.pool),
    ]);
    const ids = await restExternalIds(this.db.pool,'projects',result.items.map(({id})=>id));
    return {...result,items:result.items.flatMap(project=>ids.has(project.id) ? [projectResult(project,ids.get(project.id)!,baseUrl)] : [])};
  }

  @Post()
  @Require('project.create')
  @ApiResponse(projectResponse)
  async create(@Req() req: ActorRequest, @ApiQuery(emptyRestQuery) query: unknown, @ApiBody(projectCreateBody) body: unknown) {
    parse(emptyRestQuery,query);
    const {leadAccountId,...input} = parse(projectCreateBody,body);
    const project = await this.projects.create(req.actor,{...input,leadId:leadAccountId});
    return this.present(project,await siteBaseUrl(this.db.pool));
  }

  @Get(':projectIdOrKey')
  @Require('project.view','projectIdOrKey')
  @ApiResponse(projectResponse)
  async detail(@Req() req: ActorRequest, @ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    const [result,baseUrl] = await Promise.all([this.projects.detail(req.actor,req.scope!.projectId!), siteBaseUrl(this.db.pool)]);
    return this.present(result,baseUrl);
  }

  @Put(':projectIdOrKey')
  @Require('project.update','projectIdOrKey')
  @ApiResponse(projectResponse)
  async update(@Req() req: ActorRequest, @ApiQuery(emptyRestQuery) query: unknown, @ApiBody(projectUpdateBody) body: unknown) {
    parse(emptyRestQuery,query);
    const {leadAccountId,...fields} = parse(projectUpdateBody,body);
    const project = await this.projects.update(req.actor,req.scope!.projectId!,
      parse(updateProjectSchema,{...fields,...(leadAccountId && {leadId:leadAccountId})}));
    return this.present(project,await siteBaseUrl(this.db.pool));
  }

  private async present(project:Project,baseUrl:string) {
    const ids = await restExternalIds(this.db.pool,'projects',[project.id]);
    const id = ids.get(project.id);
    if (!id) throw restNotFound();
    return projectResult(project,id,baseUrl);
  }

  @Post(':projectIdOrKey/archive')
  @HttpCode(204)
  @Require('project.update','projectIdOrKey')
  async archive(@Req() req: ActorRequest, @ApiQuery(emptyRestQuery) query: unknown, @ApiBody(emptyRestQuery.optional()) body: unknown) {
    parse(emptyRestQuery,query);
    parse(emptyRestQuery.optional(),body);
    await this.projects.update(req.actor,req.scope!.projectId!,{archived:true});
  }

  @Post(':projectIdOrKey/restore')
  @HttpCode(204)
  @Require('project.restore','projectIdOrKey')
  async restore(@Req() req: ActorRequest, @ApiQuery(emptyRestQuery) query: unknown, @ApiBody(emptyRestQuery.optional()) body: unknown) {
    parse(emptyRestQuery,query);
    parse(emptyRestQuery.optional(),body);
    await this.projects.update(req.actor,req.scope!.projectId!,{archived:false});
  }
}

@RestV3('project/:projectIdOrKey')
@RestProjectScopeErrors()
export class RestProjectCollections {
  constructor(@Inject(Components) private readonly components: Components, @Inject(ReleaseRead) private readonly versions: ReleaseRead,
    @Inject(Database) private readonly db:Database) {}

  @Get('component')
  @Require('components.view','projectIdOrKey')
  @ApiResponse(restPageSchema(componentResponse))
  async componentList(@Req() req: ActorRequest,@ApiQuery(componentQuery) query: unknown) {
    const page = parse(componentQuery,query);
    return restPage(await this.componentPage(req,page),page.maxResults);
  }

  @Get('components')
  @Require('components.view','projectIdOrKey')
  @ApiResponse(componentResponse.array())
  async componentArray(@Req() req: ActorRequest,@ApiQuery(componentQuery) query: unknown,@Res({passthrough:true}) response: Response) {
    return restItems(await this.componentPage(req,parse(componentQuery,query)),response);
  }

  @Get('version')
  @Require('project.view','projectIdOrKey')
  @ApiResponse(restPageSchema(versionResponse))
  async versionList(@Req() req: ActorRequest,@ApiQuery(versionQuery) query: unknown) {
    const page = parse(versionQuery,query);
    return restPage(await this.versionPage(req,page),page.maxResults);
  }

  @Get('versions')
  @Require('project.view','projectIdOrKey')
  @ApiResponse(versionResponse.array())
  async versionArray(@Req() req: ActorRequest,@ApiQuery(versionQuery) query: unknown,@Res({passthrough:true}) response: Response) {
    return restItems(await this.versionPage(req,parse(versionQuery,query)),response);
  }

  private async componentPage(req: ActorRequest, page: z.output<typeof componentQuery>) {
    const {q,state} = page;
    const result = await this.components.list(req.actor,req.scope!.projectId!,{...restPageInput(page),q,state});
    return {...result,items:await publicProjectEntities(this.db,'project_components',result.items)};
  }

  private async versionPage(req: ActorRequest, page: z.output<typeof versionQuery>) {
    const {q,status} = page;
    const result = await this.versions.list(req.actor,req.scope!.projectId!,{...restPageInput(page),q,status});
    return {...result,items:await publicProjectEntities(this.db,'release_versions',result.items)};
  }
}

@RestV3('component')
@RestProjectScopeErrors()
export class RestProjectComponents {
  constructor(@Inject(Components) private readonly components: Components, @Inject(AccessService) private readonly access: AccessService,@Inject(Database) private readonly db:Database) {}

  @Post()
  @Require('components.manage',anyProject)
  @ApiResponse(componentResponse)
  async create(@Req() req: ActorRequest,@ApiQuery(emptyRestQuery) query: unknown,@ApiBody(componentCreateBody) body: unknown) {
    parse(emptyRestQuery,query);
    const {project,...input} = parse(componentCreateBody,body);
    const projectId = await requireProject(this.access,req,project,'components.manage');
    return publicProjectEntity(this.db,'project_components',await this.components.create(req.actor,projectId,input));
  }

  @Get(':restComponentId')
  @Require('components.view','restComponentId')
  @ApiResponse(componentResponse)
  async get(@Req() req: ActorRequest,@ApiParam('restComponentId',id) reference: string,@ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    return publicProjectEntity(this.db,'project_components',await this.components.get(req.actor,req.scope!.projectId!,await restInternalId(this.db.pool,'project_components',reference)));
  }

  @Put(':restComponentId')
  @Require('components.manage','restComponentId')
  @ApiResponse(componentResponse)
  async update(@Req() req: ActorRequest,@ApiParam('restComponentId',id) reference: string,@ApiQuery(emptyRestQuery) query: unknown,
    @ApiBody(componentPatchSchema) input: unknown) {
    parse(emptyRestQuery,query);
    return publicProjectEntity(this.db,'project_components',await this.components.update(req.actor,req.scope!.projectId!,await restInternalId(this.db.pool,'project_components',reference),parse(componentPatchSchema,input)));
  }

  @Delete(':restComponentId')
  @HttpCode(202)
  @Require('components.manage','restComponentId')
  @ApiResponse(componentTransferSchema)
  async remove(@Req() req: ActorRequest,@ApiParam('restComponentId',id) reference: string,@ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    return this.components.remove(req.actor,req.scope!.projectId!,await restInternalId(this.db.pool,'project_components',reference));
  }
}

@RestV3('version')
@RestProjectScopeErrors()
export class RestProjectVersions {
  constructor(@Inject(ReleaseRead) private readonly read: ReleaseRead, @Inject(Releases) private readonly releases: Releases,
    @Inject(AccessService) private readonly access: AccessService,@Inject(Database) private readonly db:Database) {}

  @Post()
  @Require('releases.manage',anyProject)
  @ApiResponse(versionResponse)
  async create(@Req() req: ActorRequest,@ApiQuery(emptyRestQuery) query: unknown,@ApiBody(versionCreateBody) body: unknown) {
    parse(emptyRestQuery,query);
    const {projectId,project,...input} = parse(versionCreateBody,body);
    const resolved = await requireProject(this.access,req,projectId ?? project!,'releases.manage');
    return publicProjectEntity(this.db,'release_versions',await this.releases.create(req.actor,resolved,parse(createVersionSchema,input)));
  }

  @Get(':restVersionId')
  @Require('project.view','restVersionId')
  @ApiResponse(versionResponse)
  async get(@Req() req: ActorRequest,@ApiParam('restVersionId',id) reference: string,@ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    return publicProjectEntity(this.db,'release_versions',await this.read.detail(req.actor,req.scope!.projectId!,await restInternalId(this.db.pool,'release_versions',reference)));
  }

  @Put(':restVersionId')
  @Require('releases.manage','restVersionId')
  @ApiResponse(versionResponse)
  async update(@Req() req: ActorRequest,@ApiParam('restVersionId',id) reference: string,@ApiQuery(emptyRestQuery) query: unknown,
    @ApiBody(updateVersionSchema) input: unknown) {
    parse(emptyRestQuery,query);
    return publicProjectEntity(this.db,'release_versions',await this.releases.update(req.actor,req.scope!.projectId!,await restInternalId(this.db.pool,'release_versions',reference),parse(updateVersionSchema,input)));
  }

  @Delete(':restVersionId')
  @HttpCode(202)
  @Require('releases.manage','restVersionId')
  @ApiResponse(versionTransferSchema)
  async remove(@Req() req: ActorRequest,@ApiParam('restVersionId',id) reference: string,@ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    return this.releases.remove(req.actor,req.scope!.projectId!,await restInternalId(this.db.pool,'release_versions',reference),'delete');
  }
}

@RestV3('project/:projectIdOrKey/properties')
@RestProjectScopeErrors()
@Require('project.view','projectIdOrKey')
export class RestProjectProperties {
  constructor(@Inject(EntityProperties) private readonly properties: EntityProperties,@Inject(Database) private readonly db: Database) {}

  @Get()
  @Header('Cache-Control','no-store')
  @ApiResponse(propertyKeys)
  async list(@Req() req: ActorRequest,@ApiQuery(restPageQuery) query: unknown) {
    const page = parse(restPageQuery,query);
    const projectId = req.scope!.projectId!;
    const [result,baseUrl] = await Promise.all([
      this.properties.project(req.actor,projectId,false,(tx, entity)=>this.properties.list(tx,entity,restPageInput(page))),
      siteBaseUrl(this.db.pool),
    ]);
    const external = (await restExternalIds(this.db.pool,'projects',[projectId])).get(projectId)!;
    const keys = result.items.map(({key})=>({key,self:baseUrl + '/rest/api/3/project/' + external + '/properties/' + encodeURIComponent(key)}));
    return {keys,...(result.nextCursor && {nextPageToken:result.nextCursor})};
  }

  @Get(':propertyKey')
  @UnscopedParams('propertyKey')
  @Header('Cache-Control','no-store')
  @ApiResponse(entityPropertyResponseSchema)
  get(@Req() req: ActorRequest,@ApiParam('propertyKey',entityPropertyKeySchema) key: string,@ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    const propertyKey = parse(entityPropertyKeySchema,key);
    return this.properties.project(req.actor,req.scope!.projectId!,false,(tx,entity)=>this.properties.read(tx,entity,propertyKey));
  }

  @Put(':propertyKey')
  @UnscopedParams('propertyKey')
  @Require('issue-extras.project-properties.edit','projectIdOrKey')
  @ApiAdditionalResponse({status:201,schema:entityPropertyResponseSchema})
  @Header('Cache-Control','no-store')
  @ApiResponse(entityPropertyResponseSchema)
  async put(@Req() req: ActorRequest,@ApiParam('propertyKey',entityPropertyKeySchema) key: string,@ApiQuery(emptyRestQuery) query: unknown,
    @ApiBody(entityPropertyValueSchema) body: unknown,@Res({passthrough:true}) response: Response) {
    parse(emptyRestQuery,query);
    const propertyKey = parse(entityPropertyKeySchema,key);
    const {status,property} = await this.properties.project(req.actor,req.scope!.projectId!,true,
      (tx,entity)=>this.properties.put(tx,entity,req.actor,propertyKey,body));
    response.status(status);
    return property;
  }

  @Delete(':propertyKey')
  @UnscopedParams('propertyKey')
  @Require('issue-extras.project-properties.edit','projectIdOrKey')
  @HttpCode(204)
  remove(@Req() req: ActorRequest,@ApiParam('propertyKey',entityPropertyKeySchema) key: string,@ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    const propertyKey = parse(entityPropertyKeySchema,key);
    return this.properties.project(req.actor,req.scope!.projectId!,true,(tx,entity)=>this.properties.remove(tx,entity,req.actor,propertyKey));
  }
}
