import { ApiBody, ApiQuery } from '../../core/api-schema';
import { cleanupLegacyGuestAdmin } from '../../core/legacy-guest-admin';
import {
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Module,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import { pageSchema, searchPageSchema, idSchema, memberSchema } from '@taskcup/shared';
import {
  AccessService,
  ApiError,
  Database,
  parse,
  UnscopedParams,
  Require,
  type ActorRequest,
} from '../../core';
import { Projects, ProjectsModule } from '../projects';
import { Roster } from './roster';
@Controller('projects/:projectId')
class MembersController {
  constructor(
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(Roster) private readonly roster: Roster,
    @Inject(Database) private readonly db: Database,
    @Inject(Projects) private readonly projects: Projects,
  ) {}
  @Get('members')
  @Require('project.members.view', 'projectId')
  list(
    @Req() req: ActorRequest,
    @Param('projectId') id: string,
    @ApiQuery(pageSchema) query: unknown,
  ) {
    return this.roster.list(req.actor, id, query);
  }
  @Get('candidates')
  @Require('project.members.manage', 'projectId')
  candidates(@Req() req: ActorRequest, @Param('projectId') id: string, @ApiQuery(searchPageSchema) query: unknown) {
    return this.projects.candidates(req.actor, query, id);
  }
  @Post('members')
  @Require('project.members.manage', 'projectId')
  upsert(
    @Req() req: ActorRequest,
    @Param('projectId') id: string,
    @ApiBody(memberSchema) body: unknown,
  ) {
    const { userId, role } = parse(memberSchema, body);
    return this.roster.upsert(req.actor,id,userId,role);
  }
  @UnscopedParams('userId')
  @Delete('members/:userId')
  @Require('project.members.manage', 'projectId')
  @HttpCode(204)
  remove(
    @Req() req: ActorRequest,
    @Param('projectId') id: string,
    @Param('userId') userId: string,
  ) {
    parse(idSchema, userId);
    return this.db.transaction(async (tx) => {
      await this.access.lockPermissionChanges(tx.client);
      const project = await this.projects.lockForChange(
        tx.client,
        id,
        req.actor,
        'project.members.manage',
      );
      if (project.leadId === userId)
        throw new ApiError(
          409,
          'CONFLICT',
          {template: 'Assign another project lead for {value} first', value: project.key},
        );
      await cleanupLegacyGuestAdmin(tx.client,userId);
      const removed = await tx.client.query(
        'DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',
        [id, userId],
      );
      if (!removed.rowCount)
        throw new ApiError(404, 'NOT_FOUND', 'Project member not found');
      await this.access.assertManagers(tx.client, [id]);
      tx.publish({
        type: 'project.member.changed',
        payload: { projectId: id, userId, role: null },
      });
    });
  }
}
@Module({
  imports: [ProjectsModule],
  controllers: [MembersController],
  exports:[Roster],
  providers: [Roster],
})
export class featureModule {}
export { Roster };
