import {Controller,HttpCode,Inject,Injectable,Post,Req} from '@nestjs/common';
import {createHash,randomUUID,timingSafeEqual} from 'node:crypto';
import type {Request} from 'express';
import {z} from 'zod';
import {automationWebhookBodySchema,automationWebhookSecretSchema,idSchema,issueKeySchema,type Actor} from '@taskcup/shared';
import {AccessService,ApiError,Database,SignedPublic,UnscopedParams,parse,wakeWorkOnCommit} from '../../core';
import {ApiBody,ApiRequestHeaders,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {auditContext} from '../../core/audit';
import {admittedAccount} from '../../core/selectable-people';
import {requireLiveMutationToken} from '../../core/token-admission';
import {IssueReader} from '../issues';
import {activeRuleOwner} from './owner';
import {AutomationRules,missingRule} from './rules';
import {requireWebhookRuleRate,reserveWebhookAdmission,WebhookThrottled} from './webhook-admission';
import {automationChainDepth,automationChainHeader,automationChainHeaderSchema,maxAutomationChainDepth} from './webhook-chain';

type Trigger={kind:'webhook';target:'none'|'payload'};
type Listener={id:string;version:number;projectId:string|null;projectIds:string[]|null;ownerId:string;actorId:string;
  enabled:boolean;deleted:boolean;hash:Buffer|null;trigger:Trigger};
const digest=(value:string)=>createHash('sha256').update(value).digest();
const targetKeys=z.array(issueKeySchema).min(1).max(30);
const accepted=z.object({accepted:z.literal(true)});
const idempotencyKey=z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/);
const empty=z.object({}).strict();
const missingTarget=()=>new ApiError(404,'NOT_FOUND','Work item not found');

@Injectable()
export class AutomationIncoming {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService,
    @Inject(IssueReader) private readonly reader:IssueReader,@Inject(AutomationRules) private readonly rules:AutomationRules) {}

  async rotate(actor:Actor,project:string|null,id:string,secret:string) {
    await this.db.transaction(async tx=>{
      await this.rules.lockManagement(tx,actor,project);
      const rule=await this.rules.get(project,id,tx.client,true);
      if(rule.trigger.kind!=='webhook')throw missingRule();
      await requireLiveMutationToken(tx.client,actor,rule.projectId??undefined);
      await this.rules.requireDelegation(actor,rule,tx);
      await tx.client.query('UPDATE automation_rules SET webhook_secret_hash=$2,version=version+1,activated_at=clock_timestamp() WHERE id=$1',
        [id,digest(secret)]);
      const context=auditContext.getStore();
      if (context) context.objectId=id;
      tx.publish({type:'automation.rule.changed',payload:{ruleId:id,projectId:rule.projectId??undefined,operation:'update'}});
    });
  }

  async accept(id:string,secret:string|undefined,input:unknown,rawKey:string|undefined,rawChain?:string) {
    const supplied=digest(typeof secret==='string'?secret.slice(0,129):'');
    const find=`SELECT id,version,project_id AS "projectId",project_ids AS "projectIds",owner_id AS "ownerId",
      actor_id AS "actorId",trigger,enabled,deleted,webhook_secret_hash AS hash FROM automation_rules WHERE id=$1 AND trigger->>'kind'='webhook'`;
    const authenticate=(rule:Listener|undefined):rule is Listener=>
      timingSafeEqual(rule?.hash??Buffer.alloc(32),supplied) && !!rule?.hash && rule.enabled && !rule.deleted;
    // Verify the credential before acquiring locks for unauthenticated traffic.
    const {rows:[candidate]}=await this.db.pool.query<Listener>(find,[id]);
    if(!authenticate(candidate))throw missingRule();
    const data=parse(automationWebhookBodySchema,input);
    const key=rawKey===undefined?randomUUID():parse(idempotencyKey,rawKey);
    const depth=await automationChainDepth(this.db,rawChain);
    const limited=depth>maxAutomationChainDepth;
    await this.db.transaction(async tx=>{
      const {client}=tx;
      await this.access.lockPermissionChanges(client,'shared');
      const {rows:[rule]}=await client.query<Listener>(find+' FOR NO KEY UPDATE',[id]);
      if(!authenticate(rule))throw missingRule();
      const owner=await activeRuleOwner(tx,this.access,rule);
      const {rows:[person]}=await client.query<{id:string;sysadmin:boolean}>(`SELECT id,sysadmin FROM users WHERE id=$1 AND ${admittedAccount('users')} FOR SHARE`,
        [rule.actorId]);
      if(!owner || !person) return false;
      const actor={...person,sessionId:''};
      if ((await client.query('SELECT FROM automation_webhook_requests WHERE rule_id=$1 AND delivery_id=$2',[id,key])).rowCount) return true;
      await requireWebhookRuleRate(client,id);
      const targets=new Map<string|null,string|null>();
      if(rule.trigger.target==='payload'){
        const keys=parse(targetKeys,data.issues);
        for(const issueKey of new Set(keys)){
          const {id:issueId,projectId}=await this.reader.find(actor,{key:issueKey},client).catch((error:unknown)=>{
            if(error instanceof ApiError && error.getStatus()===404)throw missingTarget();
            throw error;
          });
          if((rule.projectIds && !rule.projectIds.includes(projectId)) ||
            (owner.id!==actor.id && !await this.reader.canRead(owner,issueId,projectId,false,client)))throw missingTarget();
          targets.set(issueId,projectId);
        }
      }else{
        const project=rule.projectId??(rule.projectIds?.length===1?rule.projectIds[0]!:null);
        if(project && !await this.access.can(actor,'project.view',{projectId:project},client))throw missingRule();
        targets.set(null,project);
      }
      await reserveWebhookAdmission(client,id,key,targets.values(),limited);
      const context=limited?'{}':JSON.stringify({event:'webhook',webhookData:data});
      const {rows}=await client.query<{id:string;issue_id:string|null}>(`INSERT INTO automation_runs(
        rule_id,rule_version,source,issue_id,project_id,context,chain_depth,status,code,writer_xid)
        SELECT $1,$2,$3||'/'||coalesce(target.issue_id::text,'none'),target.issue_id,target.project_id,$4,$7,
          CASE WHEN $8 THEN 'limited' ELSE 'queued' END,CASE WHEN $8 THEN 'AUTOMATION_CHAIN_LIMIT' END,
          CASE WHEN $8 THEN pg_current_xact_id() END
        FROM unnest($5::uuid[],$6::uuid[]) AS target(issue_id,project_id)
        ON CONFLICT(rule_id,source) DO NOTHING RETURNING id,issue_id`,
      [id,rule.version,'webhook:'+key,context,[...targets.keys()],[...targets.values()],Math.min(depth,maxAutomationChainDepth),limited]);
      if (!limited && rows.length) wakeWorkOnCommit(client,'automation_runs');
      if (limited) for (const row of rows) tx.publish({type:'automation.run.finished',payload:{
        runId:row.id,ruleId:id,status:'limited',projectId:rule.projectId??undefined,
        issueId:rule.projectId?row.issue_id??undefined:undefined,
      }});
      await client.query(`DELETE FROM automation_webhook_requests WHERE ctid IN (
        SELECT ctid FROM automation_webhook_requests WHERE received_at<statement_timestamp()-interval '7 days'
        ORDER BY received_at LIMIT 100 FOR UPDATE SKIP LOCKED)`);
      return true;
    }).then(admitted=>{if (!admitted) throw missingRule();});
  }
}

@Controller('automation/webhook')
export class AutomationWebhookController {
  constructor(@Inject(AutomationIncoming) private readonly incoming:AutomationIncoming) {}
  @Post(':ruleId') @SignedPublic() @UnscopedParams('ruleId') @HttpCode(202) @ApiResponse(accepted)
  @ApiRequestHeaders({'X-Automation-Webhook-Token':automationWebhookSecretSchema.shape.secret,
    'Idempotency-Key':idempotencyKey.optional().describe('Deduplicates retries of the same delivery'),
    [automationChainHeader]:automationChainHeaderSchema})
  async post(@Req() req:Request,@ApiParam('ruleId',idSchema) id:string,@ApiBody(automationWebhookBodySchema) body:unknown,
    @ApiQuery(empty) query:unknown){
    parse(empty,query);
    try {
      await this.incoming.accept(parse(idSchema,id),req.get('X-Automation-Webhook-Token'),body,req.get('Idempotency-Key'),req.get(automationChainHeader));
    } catch (error) {
      if (error instanceof WebhookThrottled) req.res?.setHeader('Retry-After',String(error.retryAfter));
      throw error;
    }
    return {accepted:true as const};
  }
}
