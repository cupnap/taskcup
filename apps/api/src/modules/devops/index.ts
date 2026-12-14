import { Controller, Get, HttpCode, Inject, Module, Param, Post, Req } from '@nestjs/common';
import { devopsAcceptedSchema, devopsBulkSchema, devopsItemSchema, devopsPageSchema, devopsProjectItemSchema, idSchema, issueKeySchema,
  pageResultSchema } from '@taskcup/shared';
import { z } from 'zod';
import { AccessService, Database, parse, Require, type ActorRequest } from '../../core';
import { ApiBody, ApiParam, ApiQuery, ApiResponse } from '../../core/api-schema';
import { featureModule as IssuesModule, IssueScopeErrors, registerIssueExtension } from '../issues';
import './query';
import { DevopsCodeController } from './code';
import { DevopsCompatibilityController } from './compatibility';
import { ingestDevopsBatch } from './ingestion';
import { JiraDevopsController, JiraIssueIdController } from './jira-controller';
import { DevopsRead } from './read';
import { DevopsReleaseReadinessController } from './release-readiness';
import { DevopsReportsController } from './reports';
import { DevopsRetention, DevopsRetentionController } from './retention';
import { saveDevopsRecords } from './store';
import { DevopsTriageController } from './triage';
import { DevopsWorkflowController, DevopsWorkflowTriggers } from './workflow-triggers';

registerIssueExtension({
  key:'devopsVulnerability',
  readAction:'devops.security',
  history:{
    labelKey:'devops.vulnerability',
    visibleTo:()=>`EXISTS (SELECT FROM devops_records d WHERE d.project_id=i.project_id
      AND d.id=CASE WHEN h.field='devopsVulnerability' THEN (h.new_value#>>'{}')::uuid END)`,
    format:async (values,{client})=>{
      const ids = values.flatMap(value=>{
        const parsed = idSchema.safeParse(value);
        return parsed.success ? [parsed.data] : [];
      });
      if (!ids.length) return values.map(()=>null);
      const {rows} = await client.query<{id:string;title:string|null}>(
        "SELECT id,item->>'displayName' AS title FROM devops_records WHERE id=ANY($1::uuid[])",[ids]);
      const titles = new Map(rows.map(row=>[row.id,row.title]));
      return values.map(value=>typeof value==='string' ? titles.get(value) ?? null : null);
    },
  },
});

const empty = z.object({}).strict();

@Controller('projects/:projectId/devops')
class ProjectDevopsController {
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(DevopsRead) private readonly read:DevopsRead,
  ) {}

  @Post('bulk')
  @HttpCode(202)
  @Require('devops.publish','projectId')
  @ApiResponse(devopsAcceptedSchema)
  async publish(@Req() request:ActorRequest, @Param('projectId') projectId:string,
    @ApiBody(devopsBulkSchema) input:unknown, @ApiQuery(empty) query:unknown) {
    parse(empty,query);
    const {records} = parse(devopsBulkSchema,input);
    return ingestDevopsBatch(this.db,this.access,request.actor,projectId,records);
  }

  @Get()
  @Require('vcs.view','projectId')
  @ApiResponse(pageResultSchema(devopsProjectItemSchema))
  project(@Req() request:ActorRequest,@Param('projectId') projectId:string,@ApiQuery(devopsPageSchema) query:unknown) {
    return this.read.project(request.actor,projectId,parse(devopsPageSchema,query));
  }
}

@Controller('issues/:issueKey/devops')
@IssueScopeErrors()
@Require('vcs.view','issueKey')
class IssueDevopsController {
  constructor(@Inject(DevopsRead) private readonly read:DevopsRead) {}

  @Get()
  @ApiResponse(pageResultSchema(devopsItemSchema))
  issue(@Req() request:ActorRequest,@ApiParam('issueKey',issueKeySchema) key:string,@ApiQuery(devopsPageSchema) query:unknown) {
    return this.read.issue(request.actor,key,parse(devopsPageSchema,query));
  }
}

@Module({imports:[IssuesModule],controllers:[
  ProjectDevopsController,IssueDevopsController,DevopsTriageController,DevopsCodeController,
  DevopsReleaseReadinessController,DevopsReportsController,DevopsWorkflowController,DevopsCompatibilityController,DevopsRetentionController,
  JiraDevopsController,JiraIssueIdController,
],providers:[DevopsRead,DevopsWorkflowTriggers,DevopsRetention]})
export class featureModule {}
export {saveDevopsRecords};
export { developmentSignals, liveDevelopmentSignal, type DevelopmentSignal } from './signals';
