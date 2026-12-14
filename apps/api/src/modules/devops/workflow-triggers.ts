import { Controller, Get, Inject, Injectable, Param, Put, Req, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { developmentSignalSchema, devopsTransitionRulesSchema, type Actor, type DeliveredEvent, type DevopsTransitionRules } from '@taskcup/shared';
import { z } from 'zod';
import { AccessService, ApiError, Database, EventBus, parse, Require, wakeWorkOnCommit, type ActorRequest, type Transaction } from '../../core';
import { ApiBody, ApiQuery, ApiResponse } from '../../core/api-schema';
import { lockIssueConfiguration, lockProjectIssueConfiguration } from '../../core/issue-configuration';
import { IssueItemTransferQueue, IssueItemTransferWorker, type IssueTransferItemResult } from '../../core/issue-transfer-items';
import { admittedAccount } from '../../core/selectable-people';
import { requireLiveMutationToken } from '../../core/token-admission';
import { IssueReader, IssueStatusChanges, IssueTransitionPolicy, IssueTransitions } from '../issues';
import { developmentSignals, liveDevelopmentSignal, type DevelopmentSignal } from './signals';

const empty = z.object({}).strict();

@Controller('projects/:projectId/devops/workflow-triggers')
@Require('workflow.manage','projectId')
export class DevopsWorkflowController {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService) {}

  @Get()
  @ApiResponse(devopsTransitionRulesSchema)
  async read(@Req() req:ActorRequest,@Param('projectId') projectId:string,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    await this.access.requireProject(req.actor,'vcs.view',projectId,undefined,undefined,'read');
    const {rows:[current]} = await this.db.pool.query<DevopsTransitionRules>(
      'SELECT version,rules FROM devops_workflow_rules WHERE project_id=$1',[projectId]);
    return current ?? {version:0,rules:[]};
  }

  @Put()
  @ApiResponse(devopsTransitionRulesSchema)
  update(@Req() req:ActorRequest,@Param('projectId') projectId:string,
    @ApiBody(devopsTransitionRulesSchema) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    const {version,rules} = parse(devopsTransitionRulesSchema,body);
    const actor = req.actor;
    return this.db.transaction(async ({client})=>{
      await lockIssueConfiguration(client);
      await lockProjectIssueConfiguration(client,projectId);
      await this.access.lockPermissionChanges(client,'shared');
      await this.access.requireProject(actor,'workflow.manage',projectId,client,undefined,'write');
      await this.access.requireProject(actor,'vcs.view',projectId,client,undefined,'read');
      await requireLiveMutationToken(client,actor,projectId);
      const ids = [...new Set(rules.flatMap(rule=>[rule.fromStatusId,rule.toStatusId]))];
      const known = await client.query('SELECT id FROM issue_statuses WHERE project_id=$1 AND id=ANY($2::uuid[])',[projectId,ids]);
      if (known.rowCount!==ids.length) throw new ApiError(400,'INVALID_INPUT','Select statuses belonging to this project');
      const {rows:[saved]} = await client.query<DevopsTransitionRules>(`
        INSERT INTO devops_workflow_rules AS current(project_id,owner_id,version,rules)
        SELECT $1,$2,$3+1,$4 WHERE $3::int=0 OR EXISTS (
          SELECT FROM devops_workflow_rules existing WHERE existing.project_id=$1
        )
        ON CONFLICT(project_id) DO UPDATE SET owner_id=excluded.owner_id,version=excluded.version,
          rules=excluded.rules,changed_at=clock_timestamp()
        WHERE current.version=$3
        RETURNING version,rules`,[projectId,actor.id,version,JSON.stringify(rules)]);
      if (!saved) throw new ApiError(409,'DEVOPS_WORKFLOW_STALE','Development triggers changed. Reload the settings before saving.');
      return saved;
    });
  }
}

type ProjectJob = {id:string;actor_id:string;attempts:number};
type PendingSignal = {ordinal:string;event_id:string;issue_id:string;signal:DevelopmentSignal};

@Injectable()
export class DevopsWorkflowTriggers extends IssueItemTransferWorker<ProjectJob> implements OnModuleInit,OnModuleDestroy {
  private unsubscribe?:()=>void;
  private readonly projectQueue:IssueItemTransferQueue;
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(EventBus) private readonly bus:EventBus,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(IssueReader) private readonly reader:IssueReader,
    @Inject(IssueStatusChanges) private readonly statuses:IssueStatusChanges,
    @Inject(IssueTransitionPolicy) private readonly policy:IssueTransitionPolicy,
    @Inject(IssueTransitions) private readonly transitions:IssueTransitions,
  ) {
    const queue = new IssueItemTransferQueue(db,{
      table:'devops_workflow_jobs',owners:'devops_workflow_owners',dispatchSequence:'devops_workflow_dispatch_order',
      lock:'devops.workflow.items',quota:1,quotaCode:'DEVOPS_WORKFLOW_QUEUE_LIMIT',
    });
    super(queue);
    this.projectQueue = queue;
  }

  onModuleInit() {
    this.unsubscribe = this.bus.subscribe((event,abort)=>this.enqueue(event,abort),
      {mode:'durable',name:'devops.workflow',fromBeginning:true});
  }

  async onModuleDestroy() {
    this.unsubscribe?.();
    await super.onModuleDestroy();
  }

  private async enqueue(event:DeliveredEvent,abort:AbortSignal) {
    if (event.type==='vcs.lifecycle.changed' && event.payload.preventTransitions) return;
    const signals = developmentSignals(event).filter(signal=>signal.names.some(name=>name!=='devops.changed'));
    if (!signals.length) return;
    const projectId = signals[0]!.projectId;
    await this.db.transaction(async tx=>{
      abort.throwIfAborted();
      const {client} = tx;
      // Stage signals independently of the current rule version, including when a
      // save temporarily leaves the project without rules.
      const created = await client.query(`
        INSERT INTO devops_workflow_jobs(id)
        SELECT project_id FROM devops_workflow_rules WHERE project_id=$1 ON CONFLICT DO NOTHING RETURNING id`,[projectId]);
      const job = await client.query('SELECT id FROM devops_workflow_jobs WHERE id=$1 FOR UPDATE',[projectId]);
      if (!job.rowCount) return;
      if (created.rowCount) await this.projectQueue.admit(tx,projectId);
      const queued = await client.query(`
        INSERT INTO devops_workflow_pending(project_id,event_id,issue_id,signal)
        SELECT $1,$2,(s.value->>'issueId')::uuid,s.value
        FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY s(value,position)
        WHERE NOT EXISTS (SELECT FROM devops_workflow_receipts r
          WHERE r.event_id=$2 AND r.issue_id=(s.value->>'issueId')::uuid)
        ORDER BY s.position ON CONFLICT (event_id,issue_id) DO NOTHING`,[projectId,event.id,JSON.stringify(signals)]);
      if (queued.rowCount) {
        await client.query(`UPDATE devops_workflow_jobs SET state='queued',ready_at=clock_timestamp(),updated_at=clock_timestamp()
          WHERE id=$1 AND state='completed'`,[projectId]);
        wakeWorkOnCommit(client, 'devops_workflow_jobs');
      }
      abort.throwIfAborted();
    });
  }

  private async head({client}:Transaction, projectId:string) {
    const {rows:[pending]} = await client.query<PendingSignal>(`
      SELECT ordinal,event_id,issue_id,signal FROM devops_workflow_pending
      WHERE project_id=$1 ORDER BY ordinal LIMIT 1`,[projectId]);
    return pending;
  }

  protected async runItem(tx:Transaction,job:ProjectJob) {
    const pending = await this.head(tx,job.id);
    if (!pending) return;
    const {client} = tx;
    const {signal} = pending;
    const {projectId,issueId,names} = signal;
    await lockIssueConfiguration(client);
    await lockProjectIssueConfiguration(client,projectId);
    await this.access.lockPermissionChanges(client,'shared');
    const {rows:[row]} = await client.query<Pick<DevopsTransitionRules,'rules'>&Actor>(`
      SELECT w.rules,u.id,u.sysadmin,'' AS "sessionId"
      FROM devops_workflow_rules w JOIN users u ON u.id=w.owner_id AND ${admittedAccount('u')}
      WHERE w.project_id=$1 FOR SHARE OF w,u
    `,[projectId]);
    if (!row?.rules.some(rule=>names.includes(rule.event))) return;
    if (!await this.access.can(row,'workflow.manage',{projectId},client) ||
      !await this.access.can(row,'vcs.view',{projectId},client,'read')) return;
    await this.policy.lockSchemeForUpdate(projectId,client);
    const issue = await this.reader.find(row,{id:issueId},client,true);
    if (issue.projectId!==projectId) return;
    for (const rule of row.rules) {
      if (issue.statusId!==rule.fromStatusId || !names.includes(rule.event)) continue;
      const event = developmentSignalSchema.parse(rule.event);
      if (!await liveDevelopmentSignal(client,signal,event)) continue;
      const target = await this.statuses.prepare(tx,issue,rule.toStatusId,row);
      if (!target) continue;
      // Validators and post-functions of the chosen transition run through the shared status write.
      await this.transitions.transitionLocked(issue,target,row);
      break;
    }
  }

  protected async recordItem(tx:Transaction,job:ProjectJob,result:IssueTransferItemResult) {
    const {client} = tx;
    const pending = await this.head(tx,job.id);
    if (pending) {
      await client.query(`INSERT INTO devops_workflow_receipts(event_id,issue_id,error_code)
        SELECT id,$2,$3 FROM outbox_events WHERE id=$1 FOR KEY SHARE
        ON CONFLICT DO NOTHING`,[pending.event_id,pending.issue_id,result.errorCode ?? null]);
      await client.query('DELETE FROM devops_workflow_pending WHERE ordinal=$1',[pending.ordinal]);
    }
    await client.query(`
      UPDATE devops_workflow_jobs AS j SET attempts=0,updated_at=clock_timestamp(),ready_at=clock_timestamp(),
      state=CASE WHEN EXISTS (SELECT FROM devops_workflow_pending p WHERE p.project_id=j.id) THEN 'running' ELSE 'completed' END
      WHERE j.id=$1`,[job.id]);
    result.events.forEach(event=>tx.publish(event));
  }
}
