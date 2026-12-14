import {Controller, Get, Inject, Module, Param, Req} from '@nestjs/common';
import {
  integrationsOverviewQuerySchema, integrationsOverviewSchema, pageResultSchema, pageSchema,
  projectPluginSchema, projectRepositorySchema, type ProjectPlugin, type ProjectRepository,
} from '@taskcup/shared';
import {ApiError, Database, parse, Require, type ActorRequest} from '../../core';
import {ApiQuery, ApiResponse} from '../../core/api-schema';
import {queryPage} from '../../core/pagination';
import {IntegrationsOverviewReader} from './overview';

@Controller('admin/integrations')
@Require('integrations.overview')
class IntegrationsOverviewController {
  constructor(@Inject(IntegrationsOverviewReader) private readonly overview: IntegrationsOverviewReader) {}

  @ApiResponse(integrationsOverviewSchema)
  @Get('overview')
  async read(@Req() req: ActorRequest, @ApiQuery(integrationsOverviewQuerySchema) query: unknown) {
    parse(integrationsOverviewQuerySchema, query);
    const overview = await this.overview.read(req.actor);
    if (!overview) throw new ApiError(404, 'NOT_FOUND', 'Resource not found');
    return overview;
  }
}

@Controller('projects/:projectId/repositories')
@Require('vcs.view', 'projectId')
class ProjectRepositories {
  constructor(@Inject(Database) private readonly db: Database) {}

  @ApiResponse(pageResultSchema(projectRepositorySchema))
  @Get()
  list(@Param('projectId') projectId: string, @ApiQuery(pageSchema) query: unknown) {
    return queryPage<ProjectRepository>(this.db, {
      sql: `SELECT r.id,r.name,r.path,r.url,c.provider,c.name AS connection FROM vcs_repository_projects rp
        JOIN vcs_repositories r ON r.id=rp.repository_id JOIN vcs_connections c ON c.id=r.connection_id WHERE rp.project_id=$1`,
      values: [projectId],
    }, parse(pageSchema, query), {keys: [{column: 'path'}], id: {column: 'id'}});
  }
}

@Controller('projects/:projectId/plugins')
@Require('project.settings.view', 'projectId')
class ProjectPlugins {
  constructor(@Inject(Database) private readonly db: Database) {}

  @ApiResponse(pageResultSchema(projectPluginSchema))
  @Get()
  list(@Param('projectId') projectId: string, @ApiQuery(pageSchema) query: unknown) {
    return queryPage<ProjectPlugin>(this.db, {
      sql: `SELECT p.id,p.key,p.manifest->>'name' AS name,p.manifest->>'author' AS author,p.manifest->>'version' AS version,
        CASE WHEN p.project_ids IS NULL THEN 'site' ELSE 'project' END AS scope,
        jsonb_array_length(p.manifest->'modules')::int AS modules
        FROM plugin_installations p JOIN users u ON u.id=p.account_id
        WHERE p.enabled AND u.active AND (p.project_ids IS NULL OR $1::uuid=ANY(p.project_ids))`,
      values: [projectId],
    }, parse(pageSchema, query), {keys: [{column: 'key'}], id: {column: 'id'}});
  }
}

@Module({controllers: [IntegrationsOverviewController, ProjectRepositories, ProjectPlugins], providers: [IntegrationsOverviewReader]})
export class featureModule {}
