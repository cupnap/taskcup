import { Controller, Get, HttpCode, Inject, Post, Req } from '@nestjs/common';
import { issueKeySchema } from '@taskcup/shared';
import { z } from 'zod';
import { AccessService, Database, notFound, parse, Require, type ActorRequest } from '../../core';
import { ApiDocumentBody, ApiParam, ApiQuery, ApiResponse, ApiRootServer, ApiSecurity } from '../../core/api-schema';
import { backfillReady } from '../../core/backfill-readiness';
import { anyProject } from '../../core/routes';
import { IssueReader, IssueScopeErrors } from '../issues';
import { jiraIssueIdsBackfill } from './backfills';
import { failedById, jiraProvider, prepareJiraRecords, publishJiraDevinfo, publishJiraRecords, submittedId } from './jira-ingestion';
import { jiraBuild, jiraBuildKey, jiraBuildPayload, jiraBuildResult, jiraDeployment, jiraDeploymentKey, jiraDeploymentPayload,
  jiraDeploymentResult, jiraDevinfoPayload, jiraDevinfoResult, jiraFlag, jiraFlagPayload, jiraFlagResult, jiraSender,
  jiraVulnerability, jiraVulnerabilityPayload, jiraVulnerabilityResult, numericId } from './jira-schemas';

const unknownBulk = (limit:number)=>z.array(z.unknown()).min(1).max(limit);
const buildEnvelope = jiraBuildPayload.extend({builds:unknownBulk(100)});
const deploymentEnvelope = jiraDeploymentPayload.extend({deployments:unknownBulk(100)});
const flagEnvelope = jiraFlagPayload.extend({flags:unknownBulk(100)});
const securityEnvelope = jiraVulnerabilityPayload.extend({vulnerabilities:unknownBulk(1000)});
const devinfoEnvelope = jiraDevinfoPayload.extend({repositories:unknownBulk(100)});
const deploymentIdentity = jiraDeployment.pick({deploymentSequenceNumber:true}).extend({
  pipeline:jiraDeployment.shape.pipeline.optional(),environment:jiraDeployment.shape.environment.pick({id:true}).optional(),
}).partial();

@ApiRootServer()
@ApiSecurity({bearerAuth:[]},{oauth2:['write']})
@Controller('rest')
@Require('devops.publish',anyProject)
export class JiraDevopsController {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService) {}

  @Post('builds/0.1/bulk')
  @HttpCode(202)
  @ApiResponse(jiraBuildResult)
  async builds(@Req() {actor}:ActorRequest,@ApiDocumentBody(jiraBuildPayload) body:unknown,@ApiQuery(jiraSender) query:unknown) {
    const sender = parse(jiraSender,query);
    const {builds,providerMetadata} = parse(buildEnvelope,body);
    const provider = jiraProvider(sender,providerMetadata);
    const prepared = prepareJiraRecords(builds,jiraBuild,row=>({
      key:{pipelineId:row.pipelineId,buildNumber:row.buildNumber},issueKeys:row.issueKeys,associations:row.associations,
      record:{kind:'build',provider,pipelineId:row.pipelineId,externalId:String(row.buildNumber),sequence:row.updateSequenceNumber,
        displayName:row.displayName,url:row.url,lastUpdated:row.lastUpdated,status:row.state},
    }),raw=>{
      const key = jiraBuildKey.partial().safeParse(raw);
      return key.success ? key.data : {};
    });
    const {accepted,rejected,...unknown} = await publishJiraRecords(this.db,this.access,actor,sender,prepared);
    return {acceptedBuilds:accepted,rejectedBuilds:rejected.map(key=>({key,errors:[{message:'Invalid build or issue association'}]})),...unknown};
  }

  @Post('deployments/0.1/bulk')
  @HttpCode(202)
  @ApiResponse(jiraDeploymentResult)
  async deployments(@Req() {actor}:ActorRequest,@ApiDocumentBody(jiraDeploymentPayload) body:unknown,@ApiQuery(jiraSender) query:unknown) {
    const sender = parse(jiraSender,query);
    const {deployments,providerMetadata} = parse(deploymentEnvelope,body);
    const provider = jiraProvider(sender,providerMetadata);
    const prepared = prepareJiraRecords(deployments,jiraDeployment,row=>({
      key:{pipelineId:row.pipeline.id,environmentId:row.environment.id,deploymentSequenceNumber:row.deploymentSequenceNumber},
      issueKeys:row.issueKeys,associations:row.associations,
      record:{kind:'deployment',provider,pipelineId:row.pipeline.id,externalId:row.environment.id+':'+row.deploymentSequenceNumber,
        sequence:row.updateSequenceNumber,displayName:row.displayName,url:row.url,lastUpdated:row.lastUpdated,status:row.state,
        environment:{id:row.environment.id,name:row.environment.displayName,type:row.environment.type}},
    }),raw=>{
      const key = deploymentIdentity.safeParse(raw);
      return key.success ? jiraDeploymentKey.partial().parse({
        pipelineId:key.data.pipeline?.id,environmentId:key.data.environment?.id,deploymentSequenceNumber:key.data.deploymentSequenceNumber,
      }) : {};
    });
    const {accepted,rejected,...unknown} = await publishJiraRecords(this.db,this.access,actor,sender,prepared);
    return {acceptedDeployments:accepted,rejectedDeployments:rejected.map(key=>({key,errors:[{message:'Invalid deployment or issue association'}]})),...unknown};
  }

  @Post('featureflags/0.1/bulk')
  @HttpCode(202)
  @ApiResponse(jiraFlagResult)
  async flags(@Req() {actor}:ActorRequest,@ApiDocumentBody(jiraFlagPayload) body:unknown,@ApiQuery(jiraSender) query:unknown) {
    const sender = parse(jiraSender,query);
    const {flags,providerMetadata} = parse(flagEnvelope,body);
    const provider = jiraProvider(sender,providerMetadata);
    const prepared = prepareJiraRecords(flags,jiraFlag,row=>({
      key:row.id,issueKeys:row.issueKeys,associations:row.associations,
      record:{kind:'flag',provider,pipelineId:'feature-flags',externalId:row.id,sequence:row.updateSequenceId,
        displayName:row.displayName ?? row.key,url:row.summary.url,lastUpdated:row.summary.lastUpdated,
        enabled:row.summary.status.enabled,rollout:row.summary.status.rollout?.percentage,environments:row.details.map(detail=>({
          environment:{id:detail.environment.name,name:detail.environment.name,type:detail.environment.type},
          enabled:detail.status.enabled,rollout:detail.status.rollout?.percentage,
        }))},
    }),submittedId);
    const {accepted,rejected,...unknown} = await publishJiraRecords(this.db,this.access,actor,sender,prepared);
    return {acceptedFeatureFlags:accepted,failedFeatureFlags:failedById(rejected,'Invalid feature flag or issue association'),...unknown};
  }

  @Post('security/1.0/bulk')
  @HttpCode(202)
  @ApiResponse(jiraVulnerabilityResult)
  async security(@Req() {actor}:ActorRequest,@ApiDocumentBody(jiraVulnerabilityPayload) body:unknown,@ApiQuery(jiraSender) query:unknown) {
    const sender = parse(jiraSender,query);
    const {vulnerabilities,providerMetadata} = parse(securityEnvelope,body);
    const provider = jiraProvider(sender,providerMetadata);
    const prepared = prepareJiraRecords(vulnerabilities,jiraVulnerability,row=>({
      key:row.id,issueKeys:row.issueKeys,associations:[...row.associations ?? [],...row.addAssociations ?? []],
      security:{associations:row.removeAssociations},associationRevision:row.associationsUpdateSequenceNumber ?? row.updateSequenceNumber,
      record:{kind:'vulnerability',provider,pipelineId:'jira-security',externalId:row.id,sequence:row.updateSequenceNumber,
        displayName:row.displayName,url:row.url,lastUpdated:row.lastUpdated,severity:row.severity.level,
        status:row.status==='closed' ? 'resolved' : row.status==='ignored' ? 'dismissed' : 'open'},
    }),submittedId);
    const {accepted,rejected,...unknown} = await publishJiraRecords(this.db,this.access,actor,sender,prepared);
    return {acceptedVulnerabilities:accepted,failedVulnerabilities:failedById(rejected,'Invalid vulnerability or issue association'),...unknown};
  }

  @Post('devinfo/0.10/bulk')
  @HttpCode(202)
  @ApiResponse(jiraDevinfoResult)
  devinfo(@Req() {actor}:ActorRequest,@ApiDocumentBody(jiraDevinfoPayload) body:unknown,@ApiQuery(jiraSender) query:unknown) {
    return publishJiraDevinfo(this.db,this.access,actor,parse(jiraSender,query),parse(devinfoEnvelope,body));
  }
}

const empty = z.object({}).strict();
@Controller('issues/:issueKey/devops/jira-id')
@IssueScopeErrors()
@Require('vcs.view','issueKey')
export class JiraIssueIdController {
  constructor(@Inject(Database) private readonly db:Database,@Inject(IssueReader) private readonly reader:IssueReader) {}

  @Get()
  @ApiResponse(z.object({id:numericId}))
  id(@Req() {actor}:ActorRequest,@ApiParam('issueKey',issueKeySchema) key:string,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.db.transaction(async ({client})=>{
      const ready = backfillReady(jiraIssueIdsBackfill);
      if (ready) await client.query('SET TRANSACTION READ ONLY');
      const issue = await this.reader.find(actor,{key},client);
      const {rows:[result]} = await client.query<{id:string}>('SELECT jira_id::text AS id FROM devops_jira_issue_ids WHERE issue_id=$1',[issue.id]);
      if (result) return result;
      if (ready) throw notFound();
      // An integration can obtain a stable numeric ID for a visible legacy
      // issue before the worker reaches it. The key lock forbids an orphan
      // mapping, and the transaction retries a concurrent assignment.
      const {rows:[assigned]} = await client.query<{id:string}>(`
        INSERT INTO devops_jira_issue_ids(issue_id)
        SELECT id FROM issues WHERE id=$1 FOR KEY SHARE
        ON CONFLICT(issue_id) DO NOTHING RETURNING jira_id::text AS id
      `,[issue.id]);
      if (!assigned) throw notFound();
      return assigned;
    },{repeatableRead:true});
  }
}
