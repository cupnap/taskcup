import { Controller, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import {taskcupNumber,
  devopsAcceptedSchema, devopsBulkSchema, devopsEnvironmentTypeSchema, devopsExecutionStatusSchema,
  devopsProviderSchema, issueKeySchema,
} from '@taskcup/shared';
import { z } from 'zod';
import { AccessService, Database, parse, Require, type ActorRequest } from '../../core';
import { ApiBody, ApiQuery, ApiResponse } from '../../core/api-schema';
import { ingestDevopsBatch } from './ingestion';
import { resolveJiraIssues } from './jira-associations';
import { jiraAssociation, numericId } from './jira-schemas';

const short = z.string().max(250);
const sequence = taskcupNumber().int().safe().nonnegative();
const associations = z.object({
  issueKeys:z.array(short).max(50).optional(),
  associations:z.array(jiraAssociation).max(20).optional(),
});
const build = associations.extend({
  pipelineId:short,buildNumber:sequence,updateSequenceNumber:sequence,displayName:z.string().max(350),
  url:z.string().max(2048).nullable().optional(),lastUpdated:z.string(),state:devopsExecutionStatusSchema,
});
const deployment = build.omit({pipelineId:true,buildNumber:true}).extend({
  deploymentSequenceNumber:sequence,
  pipeline:z.object({id:short}),
  environment:z.object({id:short,displayName:short,type:devopsEnvironmentTypeSchema}),
});
const flagStatus = z.object({enabled:z.boolean(),rollout:z.object({percentage:taskcupNumber().min(0).max(100)}).optional()});
const flag = associations.extend({
  id:short,key:short,displayName:z.string().max(350),updateSequenceId:sequence,
  summary:z.object({url:z.string().max(2048).nullable().optional(),status:flagStatus,lastUpdated:z.string()}),
  details:z.array(z.object({
    environment:z.object({name:short,type:devopsEnvironmentTypeSchema}),
    status:flagStatus,
  })).max(40).optional(),
});
const buildPayload = z.object({builds:z.array(build).min(1).max(100)});
const deploymentPayload = z.object({deployments:z.array(deployment).min(1).max(100)});
const flagPayload = z.object({flags:z.array(flag).min(1).max(100)});
const sender = z.object({provider:devopsProviderSchema.default('generic')}).strict();

function references(input:z.output<typeof associations>) {
  return [
    ...(input.issueKeys ?? []),
    ...(input.associations ?? []).flatMap(ref => ['issueIdOrKeys','issueKeys'].includes(ref.associationType) ? ref.values : []),
  ];
}

@Controller('projects/:projectId/devops')
@Require('devops.publish','projectId')
export class DevopsCompatibilityController {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService) {}

  private publish<Row extends z.output<typeof associations>>(req:ActorRequest,projectId:string,rows:Row[],
    record:(row:Row,issueKeys:string[])=>unknown) {
    const refs = rows.map(references);
    return this.db.transaction(async ({client})=>{
      await this.access.lockPermissionChanges(client,'shared');
      await this.access.requireProject(req.actor,'devops.publish',projectId,client,undefined,'write');
      const ids = refs.flat().filter(value=>numericId.safeParse(value).success);
      const issues = await resolveJiraIssues(client,this.access,req.actor,ids,projectId.toLowerCase());
      const {records} = parse(devopsBulkSchema,{records:rows.map((row,index)=>{
        const issueKeys = refs[index]!.flatMap(value=>{
          const key = issueKeySchema.safeParse(value);
          const matching = issues.get(value)?.key;
          return key.success ? [key.data] : matching ? [matching] : [];
        });
        return record(row,[...new Set(issueKeys)]);
      })});
      return ingestDevopsBatch(this.db,this.access,req.actor,projectId,records);
    });
  }

  @Post('builds/bulk')
  @HttpCode(202)
  @ApiResponse(devopsAcceptedSchema)
  builds(@Req() req:ActorRequest,@Param('projectId') projectId:string,
    @ApiBody(buildPayload) body:unknown,@ApiQuery(sender) query:unknown) {
    const {provider} = parse(sender,query);
    const {builds} = parse(buildPayload,body);
    return this.publish(req,projectId,builds,(row,issueKeys)=>({
      kind:'build',provider,pipelineId:row.pipelineId,externalId:String(row.buildNumber),sequence:row.updateSequenceNumber,
      displayName:row.displayName,url:row.url,lastUpdated:row.lastUpdated,status:row.state,issueKeys,
    }));
  }

  @Post('deployments/bulk')
  @HttpCode(202)
  @ApiResponse(devopsAcceptedSchema)
  deployments(@Req() req:ActorRequest,@Param('projectId') projectId:string,
    @ApiBody(deploymentPayload) body:unknown,@ApiQuery(sender) query:unknown) {
    const {provider} = parse(sender,query);
    const {deployments} = parse(deploymentPayload,body);
    return this.publish(req,projectId,deployments,(row,issueKeys)=>({
      kind:'deployment',provider,pipelineId:row.pipeline.id,externalId:row.environment.id+':'+row.deploymentSequenceNumber,
      sequence:row.updateSequenceNumber,displayName:row.displayName,url:row.url,lastUpdated:row.lastUpdated,status:row.state,
      environment:{id:row.environment.id,name:row.environment.displayName,type:row.environment.type},issueKeys,
    }));
  }

  @Post('feature-flags/bulk')
  @HttpCode(202)
  @ApiResponse(devopsAcceptedSchema)
  featureFlags(@Req() req:ActorRequest,@Param('projectId') projectId:string,
    @ApiBody(flagPayload) body:unknown,@ApiQuery(sender) query:unknown) {
    const {provider} = parse(sender,query);
    const {flags} = parse(flagPayload,body);
    return this.publish(req,projectId,flags,(row,issueKeys)=>({
      kind:'flag',provider,pipelineId:'feature-flags',externalId:row.id,sequence:row.updateSequenceId,
      displayName:row.displayName,url:row.summary.url,lastUpdated:row.summary.lastUpdated,enabled:row.summary.status.enabled,
      rollout:row.summary.status.rollout?.percentage,issueKeys,environments:row.details?.map(detail=>({
        environment:{id:detail.environment.name,name:detail.environment.name,type:detail.environment.type},
        enabled:detail.status.enabled,rollout:detail.status.rollout?.percentage,
      })),
    }));
  }
}
