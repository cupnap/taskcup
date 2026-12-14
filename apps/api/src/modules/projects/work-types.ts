import {Controller, Delete, Get, HttpCode, Inject, Injectable, Patch, Post, Put, Req} from '@nestjs/common';
import {taskcupPipeline, createProjectWorkTypeSchema, defaultProjectWorkTypeSchema, deleteProjectWorkTypeSchema, idSchema,
  issueConfigMigrationSchema, pageResultSchema, pageSchema, projectWorkTypeSchema, projectWorkTypeRemovalSchema,
  updateProjectWorkTypeSchema, type Actor, type ProjectWorkType} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import type {z} from 'zod';
import {AccessService, ApiError, Database, parse, Require, UnscopedParams, type ActorRequest, type Transaction} from '../../core';
import {ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {lockIssueConfiguration, lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {queryPage} from '../../core/pagination';
import {requireLiveMutationToken} from '../../core/token-admission';
import {checkMigrationResources, planTypeMoves, protectCatalogueTypeContexts, queueMigration, typeBindings} from '../issue-config';

type Connection = Pick<PoolClient,'query'>;
type Scheme = {typeSchemeId:string; prioritySchemeId:string; defaultTypeId:string; memberIds:string[]};
type Create = z.output<typeof createProjectWorkTypeSchema>;
type Update = z.output<typeof updateProjectWorkTypeSchema>;
const id = taskcupPipeline(idSchema.transform(value=>value.toLowerCase()));
const unknownType = () => new ApiError(404,'NOT_FOUND','Work type not found');
const teamOnly = () => new ApiError(409,'CONFLICT','Local work types can only be managed in projects with project-local configuration');
const typesSql = `SELECT c.id,c.name,c.description,c.version,c.level,c.icon,t.position,t.is_default AS "isDefault"
  FROM issue_type_catalogue c JOIN issue_types t ON t.catalogue_id=c.id AND t.project_id=c.team_project_id
  WHERE c.team_project_id=$1 AND t.available`;

async function teamScheme(client:Connection, projectId:string) {
  const {rows:[scheme]} = await client.query<Scheme>(`SELECT owner.type_scheme_id AS "typeSchemeId",owner.priority_scheme_id AS "prioritySchemeId",
    scheme.default_id AS "defaultTypeId",scheme.member_ids AS "memberIds"
    FROM project_team_configurations owner JOIN issue_config_schemes scheme ON scheme.id=owner.type_scheme_id WHERE owner.project_id=$1`,[projectId]);
  if (!scheme) throw teamOnly();
  return scheme;
}

async function find(client:Connection, projectId:string, id:string) {
  const {rows:[row]}=await client.query<ProjectWorkType>(typesSql+' AND c.id=$2',[projectId,id]);
  if (!row) throw unknownType();
  return row;
}

async function saveScheme(client:Connection, scheme:Scheme, members:string[], defaultType=scheme.defaultTypeId) {
  await client.query('UPDATE issue_config_schemes SET member_ids=$2,default_id=$3,version=version+1 WHERE id=$1',
    [scheme.typeSchemeId,members,defaultType]);
}

function withPosition(ids:string[], id:string, position:number) {
  const members = ids.filter(entry=>entry!==id);
  members.splice(position-1,0,id);
  return members;
}

@Injectable()
export class ProjectWorkTypes {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService) {}

  async list(actor:Actor, projectId:string, input:unknown) {
    const page = parse(pageSchema,input);
    await this.access.requireProject(actor,'project.view',projectId);
    const allowed = this.access.accessibleProjects(actor);
    return queryPage<ProjectWorkType>(this.db,{sql:typesSql.replace('$1','$4')+
      ` AND c.team_project_id IN (SELECT id FROM (${allowed.sql}) allowed)`,values:[...allowed.values,projectId]},
    page,{keys:[{column:'position'}],id:{column:'id'}});
  }

  private async mutate<T>(actor:Actor, projectId:string, action:(tx:Transaction,scheme:Scheme)=>Promise<T>) {
    try {
      return await this.db.transaction(async tx=> {
        const {client} = tx;
        await lockIssueConfiguration(client);
        await lockProjectIssueConfiguration(client,projectId,'write');
        await this.access.lockPermissionChanges(client,'shared');
        await this.access.requireProject(actor,'project.update',projectId,client);
        await requireLiveMutationToken(client,actor,projectId);
        await checkMigrationResources(client,{projects:[projectId]});
        return action(tx,await teamScheme(client,projectId));
      });
    } catch (error) {
      if (typeof error==='object' && error && 'code' in error && error.code==='23505')
        throw new ApiError(409,'CONFLICT','A work type already uses this name');
      throw error;
    }
  }

  private async refresh(tx:Transaction, actor:Actor, projectId:string, scheme:Scheme) {
    await tx.client.query('SELECT issue_config_apply_types($1)',[projectId]);
    await tx.client.query('UPDATE issue_config_projects SET version=version+1 WHERE project_id=$1',[projectId]);
    tx.publish({type:'issue-config.project.changed',payload:{actorId:actor.id,projectId,
      typeSchemeId:scheme.typeSchemeId,prioritySchemeId:scheme.prioritySchemeId}});
  }

  create(actor:Actor, projectId:string, input:Create) {
    return this.mutate(actor,projectId,async (tx,scheme)=> {
      if (scheme.memberIds.length>=150) throw new ApiError(409,'CONFLICT','The team has reached its work type limit');
      const position = Math.min(input.position ?? scheme.memberIds.length+1,scheme.memberIds.length+1);
      const {rows:[type]} = await tx.client.query<{id:string}>(`INSERT INTO issue_type_catalogue(team_project_id,name,description,position,level,icon)
        VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,[projectId,input.name,input.description,position,input.level,input.icon]);
      await saveScheme(tx.client,scheme,withPosition(scheme.memberIds,type!.id,position));
      await this.refresh(tx,actor,projectId,scheme);
      return find(tx.client,projectId,type!.id);
    });
  }

  update(actor:Actor, projectId:string, typeId:string, input:Update) {
    return this.mutate(actor,projectId,async (tx,scheme)=> {
      const previous = await find(tx.client,projectId,typeId);
      if (previous.version!==input.version) throw new ApiError(409,'ISSUE_CONFIG_STALE','Reload the latest configuration before saving');
      const position = Math.min(input.position ?? previous.position,scheme.memberIds.length);
      await tx.client.query(`UPDATE issue_type_catalogue SET name=$2,description=$3,icon=$4,position=$5,version=version+1 WHERE id=$1`,
        [typeId,input.name ?? previous.name,input.description ?? previous.description,
          input.icon === undefined ? previous.icon : input.icon,position]);
      await saveScheme(tx.client,scheme,withPosition(scheme.memberIds,typeId,position));
      await this.refresh(tx,actor,projectId,scheme);
      return find(tx.client,projectId,typeId);
    });
  }

  setDefault(actor:Actor, projectId:string, typeId:string) {
    return this.mutate(actor,projectId,async (tx,scheme)=> {
      if ((await find(tx.client,projectId,typeId)).level==='subtask')
        throw new ApiError(400,'INVALID_INPUT','A subtask cannot be the default work type');
      if (scheme.defaultTypeId!==typeId) {
        await saveScheme(tx.client,scheme,scheme.memberIds,typeId);
        await this.refresh(tx,actor,projectId,scheme);
      }
      return find(tx.client,projectId,typeId);
    });
  }

  remove(actor:Actor, projectId:string, typeId:string, replacement?:string) {
    return this.mutate(actor,projectId,async (tx,scheme)=> {
      const {client} = tx;
      const source = await find(client,projectId,typeId);
      if (replacement && (replacement===typeId || (await find(client,projectId,replacement)).level!==source.level))
        throw new ApiError(409,'ISSUE_CONFIG_INVALID_REPLACEMENT','Choose a different work type of the same hierarchy level');
      if (source.isDefault && !replacement)
        throw new ApiError(409,'ISSUE_CONFIG_REPLACEMENT_REQUIRED','Choose a replacement for the default work type');
      await protectCatalogueTypeContexts(client,typeId);
      const types = await typeBindings(client,projectId);
      await tx.client.query('UPDATE issue_type_catalogue SET retired_at=statement_timestamp(),version=version+1 WHERE id=$1',[typeId]);
      await saveScheme(client,scheme,scheme.memberIds.filter(id=>id!==typeId),source.isDefault ? replacement : undefined);
      const moves = await planTypeMoves(tx,projectId,types,replacement ? {[typeId]:replacement} : {});
      await tx.client.query('UPDATE issue_config_projects SET version=version+1 WHERE project_id=$1',[projectId]);
      const migrationId = await queueMigration(tx,actor.id,moves,{type:'issue-config.project.changed',payload:{actorId:actor.id,projectId,
        typeSchemeId:scheme.typeSchemeId,prioritySchemeId:scheme.prioritySchemeId}});
      return {id:typeId,migrationId};
    });
  }

  async migration(projectId:string,id:string) {
    const {rows:[job]}=await this.db.pool.query(`SELECT id,state,processed,total,error_code AS "errorCode" FROM issue_config_migrations
      WHERE id=$1 AND project_ids @> ARRAY[$2::uuid] AND cardinality(project_ids)=1`,[id,projectId]);
    if (!job) throw new ApiError(404,'NOT_FOUND','Work type migration not found');
    return job;
  }
}

@Controller('projects/:projectId/work-types')
export class ProjectWorkTypesController {
  constructor(@Inject(ProjectWorkTypes) private readonly types:ProjectWorkTypes) {}

  @Get()
  @Require('project.settings.view','projectId')
  @ApiResponse(pageResultSchema(projectWorkTypeSchema))
  list(@Req() req:ActorRequest,@ApiQuery(pageSchema) query:unknown) {return this.types.list(req.actor,req.scope!.projectId!,query);}

  @Post()
  @Require('project.update','projectId')
  @ApiResponse(projectWorkTypeSchema)
  create(@Req() req:ActorRequest,@ApiBody(createProjectWorkTypeSchema) body:unknown) {
    return this.types.create(req.actor,req.scope!.projectId!,parse(createProjectWorkTypeSchema,body));
  }

  @Patch(':workTypeId')
  @UnscopedParams('workTypeId')
  @Require('project.update','projectId')
  @ApiResponse(projectWorkTypeSchema)
  update(@Req() req:ActorRequest,@ApiParam('workTypeId',id) typeId:unknown,@ApiBody(updateProjectWorkTypeSchema) body:unknown) {
    return this.types.update(req.actor,req.scope!.projectId!,parse(id,typeId),parse(updateProjectWorkTypeSchema,body));
  }

  @Put('default')
  @Require('project.update','projectId')
  @ApiResponse(projectWorkTypeSchema)
  setDefault(@Req() req:ActorRequest,@ApiBody(defaultProjectWorkTypeSchema) body:unknown) {
    return this.types.setDefault(req.actor,req.scope!.projectId!,parse(defaultProjectWorkTypeSchema,body).typeId.toLowerCase());
  }

  @Delete(':workTypeId')
  @UnscopedParams('workTypeId')
  @Require('project.update','projectId')
  @HttpCode(202)
  @ApiResponse(projectWorkTypeRemovalSchema)
  remove(@Req() req:ActorRequest,@ApiParam('workTypeId',id) typeId:unknown,@ApiQuery(deleteProjectWorkTypeSchema) query:unknown) {
    return this.types.remove(req.actor,req.scope!.projectId!,parse(id,typeId),parse(deleteProjectWorkTypeSchema,query).replacementId?.toLowerCase());
  }

  @Get('migrations/:migrationId')
  @UnscopedParams('migrationId')
  @Require('project.update','projectId')
  @ApiResponse(issueConfigMigrationSchema)
  migration(@Req() req:ActorRequest,@ApiParam('migrationId',id) key:unknown) {
    return this.types.migration(req.scope!.projectId!,parse(id,key));
  }
}
