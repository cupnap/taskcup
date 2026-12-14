import {Controller, Get, Inject, Param, Req} from '@nestjs/common';
import {idSchema, projectPersonSchema, type ProjectPerson} from '@taskcup/shared';
import {AccessService, Database, parse, Require, UnscopedParams, type ActorRequest} from '../../core';
import {ApiParam, ApiResponse} from '../../core/api-schema';
import {projectDirectoryPeople} from '../../core/guest-access';
import {registeredPerson} from '../../core/selectable-people';
import {notFound} from './account-state';

@Controller('projects/:projectId/people')
@Require('project.view', 'projectId')
export class ProjectPeople {
  constructor(@Inject(Database) private readonly db: Database, @Inject(AccessService) private readonly access: AccessService) {}

  @UnscopedParams('userId')
  @Get(':userId') @ApiResponse(projectPersonSchema)
  async profile(@Req() req: ActorRequest, @Param('projectId') projectId: string, @ApiParam('userId', idSchema) userId: string) {
    if (req.actor.anonymous) throw notFound();
    parse(idSchema, userId);
    const allowed = this.access.accessibleProjects(req.actor, 'project.view', 'read');
    const own = 'u.id=$1';
    const publicProfile = `(${own} OR (u.profile_visibility='public' AND p.profile_visibility='individual'))`;
    const roster = projectDirectoryPeople('$4');
    const {rows: [person]} = await this.db.pool.query<{profile: ProjectPerson}>(
      `WITH roster AS MATERIALIZED (SELECT user_id FROM (${roster}) people WHERE user_id IN ($1,$5))
      SELECT jsonb_strip_nulls(jsonb_build_object('id',u.id,'name',u.name,
        'avatar',CASE WHEN ${publicProfile} THEN u.avatar_data END,
        'jobTitle',CASE WHEN ${publicProfile} THEN nullif(u.job_title,'') END,
        'email',directory_visible_email(u,p,$1))) AS profile
      FROM users u CROSS JOIN directory_policy p
      WHERE u.id=$5 AND ${registeredPerson('u')} AND NOT u.service_account
        AND u.id IN (SELECT user_id FROM roster)
        AND $1 IN (SELECT user_id FROM roster)
        AND EXISTS (SELECT FROM (${allowed.sql}) allowed WHERE allowed.id=$4)`,
      [...allowed.values, projectId, userId],
    );
    if (!person) throw notFound();
    return person.profile;
  }
}
