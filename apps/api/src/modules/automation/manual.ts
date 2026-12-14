import {Controller, Get, HttpCode, Inject, Post, Req} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import {automationManualSchema,automationTriggerSchema,idSchema,pageResultSchema,pageSchema,type Actor,
  type AutomationInput} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService,ApiError,Database,Require,UnscopedParams,parse,wakeWorkOnCommit,type ActorRequest} from '../../core';
import {ApiBody,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {requireLiveMutationToken} from '../../core/token-admission';
import {byName,queryPage} from '../../core/pagination';
import {IssueReader,IssueScopeErrors} from '../issues';

type ManualTrigger=Extract<AutomationInput['trigger'],{kind:'manual'}>;
type ManualRule={id:string;name:string;inputs:ManualTrigger['inputs']};
const manual=automationTriggerSchema.options.find(option=>option.shape.kind.value==='manual')!;
const inputSchema=z.object({id:idSchema,name:z.string(),inputs:('inputs' in manual.shape ? manual.shape.inputs : z.never())});
const empty=z.object({}).strict();
const available=`enabled AND NOT deleted AND trigger->>'kind'='manual' AND (project_ids IS NULL OR $1=ANY(project_ids))`;

function validateInputs(fields:ManualTrigger['inputs'],values:z.infer<typeof automationManualSchema>['inputs']) {
  if (Object.keys(values).some(key=>!fields.some(field=>field.key===key)))
    throw new ApiError(400,'INVALID_INPUT','Unknown manual input');
  for (const field of fields) {
    const value=Object.hasOwn(values,field.key)?values[field.key]:undefined;
    if (field.required && (value===undefined || (typeof value==='string' && !value.trim())))
      throw new ApiError(400,'INVALID_INPUT','Missing required manual input');
    if (value!==undefined && typeof value!==(field.type==='text'?'string':field.type))
      throw new ApiError(400,'INVALID_INPUT','Incorrect manual input type');
  }
}

@Controller('issues/:issueKey/automation/rules')
@IssueScopeErrors()
@Require('automation.run','issueKey')
export class AutomationManualController {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService,
    @Inject(IssueReader) private readonly reader:IssueReader) {}

  @Get()
  @ApiResponse(pageResultSchema(inputSchema))
  async list(@Req() req:ActorRequest,@ApiQuery(pageSchema) input:unknown) {
    const {projectId,issueId}=req.scope!;
    await this.access.requireProject(req.actor,'issue.view',projectId!,this.db.pool,issueId);
    return queryPage<ManualRule>(this.db,{sql:`SELECT id,name,trigger->'inputs' AS inputs FROM automation_rules
      WHERE ${available}`,values:[projectId]},parse(pageSchema,input),byName);
  }

  @Post(':ruleId/run')
  @HttpCode(202)
  @UnscopedParams('ruleId')
  @ApiResponse(z.object({id:idSchema}))
  async run(@Req() req:ActorRequest,@ApiParam('ruleId',idSchema) rule:unknown,@ApiBody(automationManualSchema) body:unknown,
    @ApiQuery(empty) query:unknown) {
    parse(empty,query);
    const {inputs}=parse(automationManualSchema,body),id=parse(idSchema,rule);
    const actor:Actor=req.actor;
    return this.db.transaction(async({client})=>{
      await this.access.lockPermissionChanges(client,'shared');
      const issue=await this.reader.find(actor,{id:req.scope!.issueId!},client,true);
      await this.access.requireProject(actor,'automation.run',issue.projectId,client,issue.id);
      const {rows:[row]}=await client.query<{version:number;trigger:ManualTrigger}>(`SELECT version,trigger FROM automation_rules
        WHERE ${available} AND id=$2 FOR SHARE`,[issue.projectId,id]);
      if (!row) throw new ApiError(404,'NOT_FOUND','Rule not found');
      validateInputs(row.trigger.inputs,inputs);
      await requireLiveMutationToken(client,actor,issue.projectId);
      const context={event:'manual',inputs,...(actor.token && {token:actor.token})};
      const result=await client.query<{id:string}>(`INSERT INTO automation_runs(rule_id,rule_version,source,project_id,
        issue_id,initiator_id,context) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [id,row.version,'manual:'+randomUUID(),issue.projectId,issue.id,actor.id,context]);
      wakeWorkOnCommit(client,'automation_runs');
      return result.rows[0]!;
    });
  }
}
