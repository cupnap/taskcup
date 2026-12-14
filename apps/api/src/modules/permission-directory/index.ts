import {guestDirectoryFilter, requireProjectRoleRecipient} from '../../core/guest-access';
import {retainedRoleAssignment} from '../../core/legacy-guest-admin';
import {registeredPerson, selectablePerson} from '../../core/selectable-people';
import { ApiBody, ApiParam, ApiQuery, ApiResponse } from '../../core/api-schema';
import {
  Controller, Delete, Get, HttpCode, Inject, Module, Param, Patch, Post, Put, Req,
} from '@nestjs/common';
import {
  directoryKindSchema, directoryCreateSchema, searchPageSchema, directoryRoleIdSchema,
  directoryAssignmentSchema, idSchema, pageSchema, pageResultSchema, type DirectoryAssignment,
  directoryDelegationPatchSchema, directoryDelegationSchema, directoryEntrySchema, directoryGlobalGrantActionSchema,
  directoryGlobalGrantPatchSchema, directoryGlobalGrantSchema, directoryGroupPatchSchema, directoryGroupSchema,
  directoryProductPolicySchema,
} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService, ApiError, Database, parse, projectRoleHoldersSql, registerProjectScope, Require, UnscopedParams, type ActorRequest} from '../../core';
import {byName, queryPage} from '../../core/pagination';
import {ProjectsModule} from '../projects';
import {ProjectPermissionContext} from './project-context';
import {Directory} from './directory';
import {DirectoryAdministration, missing} from './administration';

const noQuery = z.object({}).strict();

registerProjectScope('assignmentId', async (id, db) => {
  const {rows:[assignment]} = await db.pool.query<{project_id:string}>(
    `SELECT project_id FROM permission_assignments a WHERE a.id=$1 AND ${retainedRoleAssignment('a')}`, [id]);
  return assignment?.project_id ?? null;
});

@Controller('permissions/directory')
@Require('permissions.admin')
class SystemDirectory {
  constructor(
    @Inject(Directory) private readonly directory: Directory,
    @Inject(DirectoryAdministration) private readonly admin: DirectoryAdministration,
  ) {}

  @Post('roles') @ApiResponse(directoryEntrySchema)
  role(@Req() req: ActorRequest, @ApiBody(directoryCreateSchema) body: unknown) {
    return this.directory.create(req.actor, 'roles', body);
  }

  @Patch('roles/:roleId') @UnscopedParams('roleId') @ApiResponse(directoryEntrySchema)
  renameRole(@Req() req: ActorRequest, @ApiParam('roleId', directoryRoleIdSchema) id: string, @ApiBody(directoryCreateSchema) body: unknown) {
    return this.directory.renameRole(req.actor, id, body);
  }

  @Delete('roles/:roleId') @UnscopedParams('roleId') @HttpCode(204)
  deleteRole(@Req() req: ActorRequest, @ApiParam('roleId', directoryRoleIdSchema) id: string) {
    return this.directory.deleteRole(req.actor, id);
  }

  @Post('groups') @Require('permission-directory.admin') @ApiResponse(directoryEntrySchema)
  group(@Req() req: ActorRequest, @ApiBody(directoryCreateSchema) body: unknown) {
    return this.directory.create(req.actor, 'groups', body);
  }

  @Get('groups/:groupId') @Require('permission-directory.groups.delegate') @UnscopedParams('groupId') @ApiResponse(directoryGroupSchema)
  groupDetail(@Req() req: ActorRequest, @ApiParam('groupId', idSchema) id: string) {
    return this.admin.group(req.actor, id);
  }

  @Patch('groups/:groupId') @Require('permission-directory.admin') @UnscopedParams('groupId') @ApiResponse(directoryGroupSchema)
  renameGroup(@Req() req: ActorRequest, @ApiParam('groupId', idSchema) id: string, @ApiBody(directoryGroupPatchSchema) body: unknown) {
    return this.admin.updateGroup(req.actor, id, body);
  }

  @Delete('groups/:groupId') @Require('permission-directory.admin') @UnscopedParams('groupId') @HttpCode(204)
  deleteGroup(@Req() req: ActorRequest, @ApiParam('groupId', idSchema) id: string) {
    return this.admin.deleteGroup(req.actor, id);
  }

  @Get('groups/:groupId/members') @Require('permission-directory.groups.delegate') @UnscopedParams('groupId')
  @ApiResponse(pageResultSchema(directoryEntrySchema))
  members(@Req() req: ActorRequest, @ApiParam('groupId', idSchema) groupId: string, @ApiQuery(searchPageSchema) query: unknown) {
    return this.directory.members(req.actor, groupId, query);
  }

  @Get('groups/:groupId/candidates') @Require('permission-directory.groups.delegate') @UnscopedParams('groupId')
  @ApiResponse(pageResultSchema(directoryEntrySchema))
  candidates(@Req() req: ActorRequest, @ApiParam('groupId', idSchema) groupId: string, @ApiQuery(searchPageSchema) query: unknown) {
    return this.admin.candidates(req.actor, groupId, query);
  }

  @Put('groups/:groupId/members/:userId') @UnscopedParams('groupId','userId') @HttpCode(204)
  @Require('permission-directory.groups.delegate')
  add(@Req() req: ActorRequest, @ApiParam('groupId', idSchema) groupId: string, @ApiParam('userId', idSchema) userId: string) {
    return this.directory.changeMember(req.actor,groupId,userId,true);
  }

  @Delete('groups/:groupId/members/:userId') @UnscopedParams('groupId','userId') @HttpCode(204)
  @Require('permission-directory.groups.delegate')
  remove(@Req() req: ActorRequest, @ApiParam('groupId', idSchema) groupId: string, @ApiParam('userId', idSchema) userId: string) {
    return this.directory.changeMember(req.actor,groupId,userId,false);
  }

  @Get('groups/:groupId/administrators') @Require('permission-directory.admin') @UnscopedParams('groupId')
  @ApiResponse(directoryDelegationSchema)
  admins(@ApiParam('groupId', idSchema) groupId: string, @ApiQuery(noQuery) query: unknown) {
    parse(noQuery, query);
    return this.admin.admins(groupId);
  }

  @Put('groups/:groupId/administrators') @Require('permission-directory.admin') @UnscopedParams('groupId')
  @ApiResponse(directoryDelegationSchema)
  setAdmins(@Req() req: ActorRequest, @ApiParam('groupId', idSchema) groupId: string,
    @ApiBody(directoryDelegationPatchSchema) body: unknown) {
    return this.admin.changeAdmins(req.actor, groupId, body);
  }

  @Get('delegated-groups') @Require('permission-directory.groups.delegate') @ApiResponse(pageResultSchema(directoryGroupSchema))
  delegated(@Req() req: ActorRequest, @ApiQuery(searchPageSchema) query: unknown) {
    return this.admin.delegated(req.actor, query);
  }

  @Get('product-access') @Require('permission-directory.admin') @ApiResponse(directoryProductPolicySchema)
  product(@ApiQuery(noQuery) query: unknown) {
    parse(noQuery, query);
    return this.admin.product();
  }

  @Patch('product-access') @Require('permission-directory.admin') @ApiResponse(directoryProductPolicySchema)
  configureProduct(@Req() req: ActorRequest, @ApiBody(directoryProductPolicySchema) body: unknown) {
    return this.admin.changeProduct(req.actor, body);
  }

  @Get('global-grants') @Require('permission-directory.admin') @ApiResponse(z.object({items: z.array(directoryGlobalGrantSchema)}))
  globalGrants(@ApiQuery(noQuery) query: unknown) {
    parse(noQuery, query);
    return this.admin.grants();
  }

  @Put('global-grants/:action') @Require('permission-directory.admin') @UnscopedParams('action') @ApiResponse(directoryGlobalGrantSchema)
  changeGrant(@Req() req: ActorRequest, @ApiParam('action', directoryGlobalGrantActionSchema) action: string,
    @ApiBody(directoryGlobalGrantPatchSchema) body: unknown) {
    return this.admin.changeGrant(req.actor, action, body);
  }

  @Get(':kind') @UnscopedParams('kind') @ApiResponse(pageResultSchema(directoryEntrySchema))
  list(@Req() req: ActorRequest, @ApiParam('kind', directoryKindSchema) kind: string, @ApiQuery(searchPageSchema) query: unknown) {
    return this.directory.list(req.actor, kind, query);
  }
}

const assignments = `SELECT a.id,a.role_id AS "roleId", r.name AS "roleName",
  CASE WHEN a.user_id IS NULL THEN 'group' ELSE 'user' END AS kind,
  coalesce(a.user_id,a.group_id) AS "subjectId", coalesce(u.name,g.name) AS name
  FROM permission_assignments a JOIN permission_roles r ON r.id=a.role_id
  LEFT JOIN users u ON u.id=a.user_id LEFT JOIN permission_groups g ON g.id=a.group_id`;

@Controller('projects/:projectId/permissions')
@Require('permissions.manage', 'projectId')
class ProjectDirectory {
  constructor(
    @Inject(Directory) private readonly directory: Directory,
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  @Get('directory/:kind') @UnscopedParams('kind')
  options(@Req() req: ActorRequest, @Param('projectId') projectId: string,
    @ApiParam('kind', directoryKindSchema) kind: string, @ApiQuery(searchPageSchema) query: unknown) {
    return this.directory.list(req.actor, kind, query, projectId);
  }

  @Get('assignments')
  assignments(@Req() req: ActorRequest, @Param('projectId') id: string, @ApiQuery(pageSchema) query: unknown) {
    return queryPage<DirectoryAssignment>(this.db,{
      sql: assignments + ` WHERE a.project_id=$1 AND ${retainedRoleAssignment('a')} AND (a.group_id IS NOT NULL OR
        (${registeredPerson('u')} AND ${guestDirectoryFilter('$2','u.id')}))`, values: [id,req.actor.id],
      cursorContext: JSON.stringify(['project-role-assignments',req.actor.id,id]),
    },parse(pageSchema,query),byName);
  }

  @Post('assignments')
  assign(@Req() req: ActorRequest, @Param('projectId') projectId: string, @ApiBody(directoryAssignmentSchema) input: unknown) {
    const {kind, roleId, subjectId} = parse(directoryAssignmentSchema, input);
    return this.db.transaction(async tx=>{
      const {client} = tx;
      await this.access.lockPermissionChanges(client);
      await this.access.requireProject(req.actor,'permissions.manage',projectId,client);
      if (!await this.access.can(req.actor,'permission-directory.people.browse',undefined,client)) {
        const visibleSubject = kind === 'user' ? `SELECT FROM (${projectRoleHoldersSql('$2')}) roster WHERE user_id=$1 OR $1=$3`
          : `SELECT FROM permission_effective_group_members WHERE group_id=$1 AND user_id=$3
             UNION ALL SELECT FROM permission_assignments WHERE project_id=$2 AND group_id=$1`;
        if (!(await client.query(visibleSubject, [subjectId, projectId, req.actor.id])).rowCount) throw missing('Role recipient');
      }
      const subject = kind==='user' ? `SELECT id FROM users WHERE id=$3 AND ${selectablePerson('users')}` :
        'SELECT id FROM permission_groups WHERE id=$3';
      const role = await client.query('SELECT 1 FROM permission_roles WHERE id=$1',[roleId]);
      if (!role.rowCount) throw missing('Role');
      if (kind === 'user') await requireProjectRoleRecipient(client, roleId, subjectId);
      const {rows: [row]} = await client.query<{id:string}>(
        `INSERT INTO permission_assignments(project_id,role_id,${kind==='user'?'user_id':'group_id'})
         SELECT $1,$2,s.id FROM (${subject}) s
         ON CONFLICT(project_id,role_id,user_id,group_id) DO UPDATE SET role_id=excluded.role_id RETURNING id`,
        [projectId,roleId,subjectId]);
      if (!row) throw missing('Role recipient');
      tx.publish({type:'permissions.changed',payload:{projectId}});
      return (await client.query<DirectoryAssignment>(assignments + ' WHERE a.id=$1',[row.id])).rows[0]!;
    });
  }

  @Delete('assignments/:assignmentId') @HttpCode(204)
  remove(@Req() req: ActorRequest, @Param('projectId') projectId: string, @Param('assignmentId') id: string) {
    parse(idSchema,id);
    return this.db.transaction(async tx=>{
      const {client} = tx;
      await this.access.lockPermissionChanges(client);
      await this.access.requireProject(req.actor,'permissions.manage',projectId,client);
      const removed = await client.query(
        `DELETE FROM permission_assignments a WHERE a.project_id=$1 AND a.id=$2 AND ${retainedRoleAssignment('a')}`, [projectId,id]);
      if (!removed.rowCount) throw new ApiError(404,'NOT_FOUND','Role assignment not found');
      await this.access.assertManagers(client,[projectId]);
      tx.publish({type:'permissions.changed',payload:{projectId}});
    });
  }
}

@Module({
  imports:[ProjectsModule],controllers:[SystemDirectory,ProjectDirectory,ProjectPermissionContext],
  providers:[Directory,DirectoryAdministration],exports:[Directory],
})
export class featureModule {}
export {Directory};
