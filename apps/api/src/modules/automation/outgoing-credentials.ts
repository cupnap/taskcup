import {Controller,Delete,Get,HttpCode,Inject,Injectable,Put,Req} from '@nestjs/common';
import {taskcupPipeline, taskcupNumber,idSchema,type Actor,type AutomationStep} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {AccessService,ApiError,Database,parse,Require,UnscopedParams,type Transaction} from '../../core';
import type {ActorRequest} from '../../core';
import {ApiBody,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {auditContext} from '../../core/audit';
import {requireLiveMutationToken} from '../../core/token-admission';
import {SecretStore} from '../secrets';
import {checkedUrl,credentialInput,headerValue,isAutomationOutgoing,outgoingAllowsCredential,readAwsCredentials} from './outgoing-config';
import {requireRuleDelegation,type RuleDelegation} from './owner';

type Connection=Pick<PoolClient,'query'>;
type StepContext=RuleDelegation & {version:number;step:AutomationStep|null};
export type OutgoingCredential={secret:string;header?:string};
const credentialRef=(revision:string)=>({namespace:'automation.outgoing.credential',reference:revision});
const missing=()=>new ApiError(404,'NOT_FOUND','Outgoing rule step not found');
const stepIndex=taskcupPipeline(taskcupPipeline(z.string().regex(/^(0|[1-9]\d?)$/).transform(Number)).pipe(taskcupNumber().int().max(63)));
const empty=z.object({}).strict();
const configured=z.object({configured:z.boolean()});

@Injectable()
export class AutomationOutgoingCredentials {
  constructor(@Inject(Database) private readonly db:Database,@Inject(SecretStore) private readonly secrets:SecretStore,
    @Inject(AccessService) private readonly access:AccessService) {}

  private async step(client:Connection,id:string,projectId:string|null,index:number,lock=false) {
    const {rows:[row]}=await client.query<StepContext>(`SELECT version,project_id AS "projectId",actor_mode AS "actorMode",
      actor_id AS "actorId",owner_id AS "ownerId",steps->($3::int) AS step FROM automation_rules
      WHERE id=$1 AND NOT deleted AND ($2::uuid IS NULL OR project_id=$2) ${lock?'FOR UPDATE':''}`,[id,projectId,index]);
    const step=row?.step;
    if (step?.kind!=='extension' || !isAutomationOutgoing(step.name) || !outgoingAllowsCredential(step.name)) throw missing();
    return {...row!,step};
  }

  async revision(client:Connection,id:string,index:number,version:number) {
    const {rows:[row]}=await client.query<{revision:string}>(`SELECT revision FROM automation_outgoing_credentials
      WHERE rule_id=$1 AND step=$2 AND rule_version=$3`,[id,index,version]);
    return row?.revision??null;
  }

  async get(projectId:string|null,id:string,index:number) {
    return this.db.transaction(async ({client})=>{
      const {version}=await this.step(client,id,projectId,index);
      return {configured:!!await this.revision(client,id,index,version)};
    });
  }

  async read(client:Connection,revision:string) {
    const raw=await this.secrets.read(client,credentialRef(revision));
    return raw ? JSON.parse(raw) as OutgoingCredential : null;
  }

  async save(actor:Actor,projectId:string|null,id:string,index:number,input:z.output<typeof credentialInput>) {
    return this.db.transaction(async tx=>{
      await this.access.lockPermissionChanges(tx.client,'shared');
      const rule=await this.step(tx.client,id,projectId,index,true);
      await this.admit(tx,actor,projectId,rule);
      const {step,version,projectId:project}=rule;
      if (version!==input.version) throw new ApiError(409,'CONFLICT','Rule was changed');
      let header:string|undefined;
      if (step.name==='automation.sns') readAwsCredentials(input.secret);
      else parse(headerValue,input.secret);
      if (step.name==='automation.request' || step.name==='automation.confluence') {
        if (!step.config.url || step.config.url.includes('{{'))
          throw new ApiError(400,'INVALID_INPUT','A fixed HTTPS URL is required for authenticated requests');
        checkedUrl(step.config.url,true);
      }
      if (step.name==='automation.request') header=(input.header??'authorization').toLowerCase();
      else if (input.header) throw new ApiError(400,'INVALID_INPUT','This action uses a fixed credential header');
      await tx.client.query('DELETE FROM automation_outgoing_credentials WHERE rule_id=$1 AND step=$2',[id,index]);
      const {rows:[row]}=await tx.client.query<{revision:string}>(`INSERT INTO automation_outgoing_credentials(rule_id,step,rule_version)
        VALUES($1,$2,$3) RETURNING revision`,[id,index,version]);
      await this.secrets.put(tx.client,credentialRef(row!.revision),JSON.stringify({secret:input.secret,header}));
      tx.publish({type:'automation.rule.changed',payload:{ruleId:id,projectId:project??undefined,operation:'update'}});
      const audit=auditContext.getStore();
      if (audit) audit.objectId=id;
      return {configured:true};
    });
  }

  async remove(actor:Actor,projectId:string|null,id:string,index:number) {
    await this.db.transaction(async tx=>{
      await this.access.lockPermissionChanges(tx.client,'shared');
      const rule=await this.step(tx.client,id,projectId,index,true);
      await this.admit(tx,actor,projectId,rule);
      await tx.client.query('DELETE FROM automation_outgoing_credentials WHERE rule_id=$1 AND step=$2',[id,index]);
      tx.publish({type:'automation.rule.changed',payload:{ruleId:id,projectId:rule.projectId??undefined,operation:'update'}});
      const audit=auditContext.getStore();
      if (audit) audit.objectId=id;
    });
  }

  private async admit(tx:Transaction,actor:Actor,projectId:string|null,rule:RuleDelegation) {
    await requireLiveMutationToken(tx.client,actor,rule.projectId??undefined);
    if (!await this.access.can(actor,projectId?'automation.manage':'automation.admin',{projectId:projectId??undefined},tx.client,'write'))
      throw new ApiError(403,'FORBIDDEN','Permission denied');
    await requireRuleDelegation(this.access,actor,rule,tx);
  }
}

class CredentialRoutes {
  constructor(@Inject(AutomationOutgoingCredentials) private readonly credentials:AutomationOutgoingCredentials) {}

  @Get(':ruleId/outgoing-credentials/:step') @UnscopedParams('ruleId','step') @ApiResponse(configured)
  get(@Req() req:ActorRequest,@ApiParam('ruleId',idSchema) id:string,@ApiParam('step',stepIndex) step:string,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.credentials.get(req.scope?.projectId??null,parse(idSchema,id),parse(stepIndex,step));
  }

  @Put(':ruleId/outgoing-credentials/:step') @UnscopedParams('ruleId','step') @ApiResponse(configured)
  async put(@Req() req:ActorRequest,@ApiParam('ruleId',idSchema) id:string,@ApiParam('step',stepIndex) step:string,
    @ApiBody(credentialInput) input:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    const result=await this.credentials.save(req.actor,req.scope?.projectId??null,parse(idSchema,id),parse(stepIndex,step),parse(credentialInput,input));
    return {configured:result.configured};
  }

  @Delete(':ruleId/outgoing-credentials/:step') @UnscopedParams('ruleId','step') @HttpCode(204)
  remove(@Req() req:ActorRequest,@ApiParam('ruleId',idSchema) id:string,@ApiParam('step',stepIndex) step:string,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.credentials.remove(req.actor,req.scope?.projectId??null,parse(idSchema,id),parse(stepIndex,step));
  }
}

@Controller('projects/:projectId/automation/rules') @Require('automation.manage','projectId')
export class ProjectOutgoingCredentials extends CredentialRoutes {}
@Controller('admin/automation/rules') @Require('automation.admin')
export class AdminOutgoingCredentials extends CredentialRoutes {}
