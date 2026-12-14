import { Controller, Get, Inject, Param, Req } from '@nestjs/common';
import { devopsReleaseReadinessSchema, idSchema } from '@taskcup/shared';
import { z } from 'zod';
import { AccessService, Database, parse, Require, UnscopedParams, visibleIssues, type ActorRequest } from '../../core';
import { ApiParam, ApiQuery, ApiResponse } from '../../core/api-schema';
import { findVersion, fixVersionIssueIds } from '../releases';

const empty = z.object({}).strict();
type Readiness = {total:number;deployed:number;latest:Date|null};

@Controller('projects/:projectId/devops/releases/:versionId')
@Require('vcs.view','projectId')
export class DevopsReleaseReadinessController {
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
  ) {}

  @Get()
  @UnscopedParams('versionId')
  @ApiResponse(devopsReleaseReadinessSchema)
  readiness(@Req() {actor}:ActorRequest,@Param('projectId') projectId:string,
    @ApiParam('versionId',idSchema) id:string,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    const versionId = parse(idSchema,id);
    const visible = visibleIssues(this.access,actor);
    const project = '$'+(visible.values.length+1);
    const version = '$'+(visible.values.length+2);
    return this.db.transaction(async ({client})=>{
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await this.access.requireProject(actor,'vcs.view',projectId,client,undefined,'read');
      await findVersion(client,projectId,versionId);
      const {rows:[row]} = await client.query<Readiness>(`
        WITH members AS MATERIALIZED (
          SELECT i.id FROM (${visible.sql}) i WHERE i.project_id=${project}
            AND i.id IN (${fixVersionIssueIds(project,version)})
        ), production AS (
          SELECT l.issue_id,max(d.last_updated) AS deployed_at
          FROM devops_records d JOIN devops_issue_links l ON l.record_id=d.id JOIN members i ON i.id=l.issue_id
          WHERE d.project_id=${project} AND d.kind='deployment' AND d.item IS NOT NULL
            AND d.status='successful' AND d.environment_type='production' AND d.last_updated<=statement_timestamp()
          GROUP BY l.issue_id
        )
        SELECT (SELECT count(*)::int FROM members) AS total,count(*)::int AS deployed,max(deployed_at) AS latest FROM production`,
      [...visible.values,projectId,versionId]);
      return {visibleIssues:row!.total,deployedIssues:row!.deployed,
        undeliveredIssues:row!.total-row!.deployed,latestDeploymentAt:row!.latest?.toISOString() ?? null};
    });
  }
}
