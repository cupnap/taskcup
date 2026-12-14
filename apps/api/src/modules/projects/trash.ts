import {Controller, Delete, Get, HttpCode, Inject, Injectable, Post, Req} from '@nestjs/common';
import {idSchema, pageResultSchema, pageSchema, projectResultSchema, projectTrashDays, type Actor, type Project} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService, ApiError, Database, parse, Require, UnscopedParams, type ActorRequest} from '../../core';
import {ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {byName, queryPage} from '../../core/pagination';
import {auditContext} from '../../core/audit';
import {requireLiveMutationToken} from '../../core/token-admission';

const emptyBody = z.object({}).strict();
const confirmedPurge = z.object({confirm:z.literal(true)}).strict();
type TrashOperation = 'remove' | 'restore' | 'teamRemove' | 'purge';
const missing = () => new ApiError(404,'NOT_FOUND','Project not found');

@Injectable()
export class ProjectTrash {
  constructor(@Inject(Database) private readonly db: Database, @Inject(AccessService) private readonly access: AccessService) {}

  async list(query:unknown) {
    const page = await queryPage<Omit<Project,'trashedByName'> & {trashedByName:string|null}>(this.db, {
      sql:`SELECT p.id,p.key,p.name,p.description,p.lead_id AS "leadId",u.name AS "leadName",p.avatar,
        p.archived,NULL AS role,ARRAY[]::text[] AS actions,p.trashed_at AS "trashedAt",operator.name AS "trashedByName",
        coalesce(p.trash_purge_requested_at,p.trashed_at+$1*interval '1 day') AS "purgeAt",
        p.trash_purge_requested_at IS NOT NULL AS "purgeScheduled"
        FROM projects p JOIN users u ON u.id=p.lead_id LEFT JOIN users operator ON operator.id=p.trashed_by_id
        WHERE p.trash_purge_requested_at IS NOT NULL OR p.trashed_at>statement_timestamp()-$1*interval '1 day'`,
      values:[projectTrashDays],
    }, parse(pageSchema,query), byName);
    return {...page, items:page.items.map(({trashedByName,...project})=>({...project,...(trashedByName && {trashedByName})}))};
  }

  set(actor:Actor, projectId:string, operation:TrashOperation) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client,'shared');
      await this.access.lockProjectArchive(client,projectId,'exclusive');
      if (operation==='teamRemove') await this.access.requireProject(actor,'projects.trash.team',projectId,client);
      else if (!await this.access.can(actor,'projects.trash',{},client))
        throw new ApiError(403,'FORBIDDEN','Permission denied');
      await requireLiveMutationToken(client,actor,projectId);
      const {rows:[project]} = await client.query<{deleted:boolean; expired:boolean; management:string; pending:boolean}>(
        `SELECT trashed_at IS NOT NULL AS deleted,management,trash_purge_requested_at IS NOT NULL AS pending,
          trashed_at<=statement_timestamp()-$2*interval '1 day' AS expired FROM projects WHERE id=$1 FOR UPDATE`,
        [projectId,projectTrashDays]);
      if (!project) throw missing();
      if (operation==='teamRemove' && project.management!=='team') throw new ApiError(403,'FORBIDDEN','Permission denied');
      const audit = auditContext.getStore();
      if (audit) audit.projectId = projectId;
      if (operation==='purge') {
        if (!project.deleted) throw missing();
        await client.query(`UPDATE projects SET trash_purge_requested_at=coalesce(trash_purge_requested_at,statement_timestamp())
          WHERE id=$1`,[projectId]);
        return;
      }
      const deleting = operation!=='restore';
      if (!deleting && (project.expired || project.pending)) throw missing();
      if (project.deleted===deleting) return;
      await client.query(`UPDATE projects SET trashed_at=CASE WHEN $2 THEN statement_timestamp() END,
        trashed_by_id=CASE WHEN $2 THEN $3::uuid END WHERE id=$1`,[projectId,deleting,actor.id]);
      tx.publish({type:deleting?'project.trashed':'project.recovered',payload:{projectId,actorId:actor.id}});
      tx.publish({type:'permissions.changed',payload:{projectId}});
    });
  }
}

@Controller('projects')
export class ProjectTrashController {
  constructor(@Inject(ProjectTrash) private readonly trash:ProjectTrash) {}

  @Get('trash')
  @Require('projects.trash.view')
  @ApiResponse(pageResultSchema(projectResultSchema))
  list(@ApiQuery(pageSchema) query:unknown) {return this.trash.list(query);}

  @Post(':projectId/trash')
  @HttpCode(204)
  @Require('projects.trash')
  @UnscopedParams('projectId')
  remove(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) id:string,@ApiBody(emptyBody.optional()) body:unknown) {
    parse(emptyBody,body ?? {});
    return this.trash.set(req.actor,parse(idSchema,id),'remove');
  }

  @Post(':projectId/trash/team')
  @HttpCode(204)
  @Require('projects.trash.team','projectId')
  removeTeam(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) id:string,@ApiBody(emptyBody.optional()) body:unknown) {
    parse(emptyBody,body ?? {});
    return this.trash.set(req.actor,parse(idSchema,id),'teamRemove');
  }

  @Post(':projectId/trash/purge')
  @HttpCode(204)
  @Require('projects.trash')
  @UnscopedParams('projectId')
  purge(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) id:string,@ApiBody(confirmedPurge) body:unknown) {
    parse(confirmedPurge,body);
    return this.trash.set(req.actor,parse(idSchema,id),'purge');
  }

  @Delete(':projectId/trash')
  @HttpCode(204)
  @Require('projects.trash')
  @UnscopedParams('projectId')
  restore(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) id:string) {
    return this.trash.set(req.actor,parse(idSchema,id),'restore');
  }
}
