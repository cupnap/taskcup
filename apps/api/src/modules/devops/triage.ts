import { Controller, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import { devopsTriageResultSchema, devopsTriageSchema, idSchema } from '@taskcup/shared';
import { z } from 'zod';
import { AccessService, ApiError, Database, parse, Require, UnscopedParams, visibleIssues, type ActorRequest } from '../../core';
import { ApiBody, ApiParam, ApiQuery, ApiResponse } from '../../core/api-schema';
import { requireLiveMutationToken } from '../../core/token-admission';
import { Issues, recordIssueChanges } from '../issues';

const empty = z.object({}).strict();
const missing = () => new ApiError(404,'NOT_FOUND','Resource not found');

@Controller('projects/:projectId/devops/vulnerabilities/:recordId/issues')
@Require('issue.create','projectId')
export class DevopsTriageController {
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(Issues) private readonly issues:Issues,
  ) {}

  @Post()
  @UnscopedParams('recordId')
  @HttpCode(200)
  @ApiResponse(devopsTriageResultSchema)
  triage(@Req() req:ActorRequest,@Param('projectId') projectId:string,@ApiParam('recordId',idSchema) id:string,
    @ApiBody(devopsTriageSchema) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    projectId = projectId.toLowerCase();
    id = parse(idSchema,id).toLowerCase();
    const input = parse(devopsTriageSchema,body);
    const actor = req.actor;
    return this.db.transaction(async tx=>{
      const {client} = tx;
      await this.access.lockPermissionChanges(client,'shared');
      await this.access.requireProject(actor,'vcs.view',projectId,client,undefined,'read');
      await this.access.requireProject(actor,'devops.security',projectId,client,undefined,'read');
      await requireLiveMutationToken(client,actor,projectId);
      const {rows:[record]} = await client.query<{discoverable:boolean;revision:number}>(`
        SELECT discoverable,revision::float8 AS revision FROM devops_records
        WHERE project_id=$1 AND id=$2 AND kind='vulnerability' AND item IS NOT NULL FOR UPDATE
      `,[projectId,id]);
      if (!record) throw missing();
      const scope = visibleIssues(this.access,actor);
      const visible = scope.sql.replace(/\$(\d+)/g,(_,n:string)=>'$'+(Number(n)+2));
      const {rows:linked} = await client.query<{triaged:boolean;key:string|null}>(`
        SELECT l.triaged,p.key||'-'||i.number AS key
        FROM devops_issue_links l
        LEFT JOIN (${visible}) v ON v.id=l.issue_id AND v.project_id=$1
        LEFT JOIN projects p ON p.id=v.project_id LEFT JOIN issues i ON i.id=v.id
        WHERE l.record_id=$2
      `,[projectId,id,...scope.values]);
      const prior = linked.find(x=>x.triaged);
      if (prior?.key) return {key:prior.key};
      if (prior || !linked.some(x=>x.key) && (!record.discoverable || linked.length)) throw missing();

      const created = await this.issues.createInTransaction(tx,actor,projectId,input,async issueId=>{
        await client.query('INSERT INTO devops_issue_links(record_id,issue_id,triaged) VALUES($1,$2,true)',[id,issueId]);
        await recordIssueChanges(tx,{id:issueId,projectId},actor.id,[{field:'devopsVulnerability',before:null,after:id}]);
        tx.publish({type:'devops.changed',payload:{projectId,captures:[{
          id,kind:'vulnerability',revision:record.revision,issueIds:[issueId],linkedIssueIds:[issueId],deleted:false,
        }]}});
      });
      return {key:created.result.key};
    });
  }
}
