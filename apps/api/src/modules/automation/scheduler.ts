import {admittedAccount} from '../../core/selectable-people';
import {HttpException, Inject, Injectable, Logger} from '@nestjs/common';
import {type Actor,type AutomationInput} from '@taskcup/shared';
import {AccessService,ApiError,Database,wakeWorkOnCommit,type Transaction} from '../../core';
import {TransferWorker} from '../../core/transfer-worker';
import {QueryService} from '../query';
import {parseAutomationCron} from './cron';
import {activeRuleOwner} from './owner';

type Scheduled=Extract<AutomationInput['trigger'],{kind:'scheduled'}>;
type Schedule={id:string;version:number;actor_id:string;owner_id:string;project_id:string|null;project_ids:string[]|null;trigger:Scheduled;
  activated_at:Date;scheduled_minute:Date|null;at:Date;sysadmin:boolean;active:boolean};
const maxScheduledIssues=1000;
const enabledSchedule="r.enabled AND NOT r.deleted AND r.trigger->>'kind'='scheduled'";

@Injectable()
export class AutomationScheduler extends TransferWorker {
  constructor(@Inject(Database) private readonly db:Database,@Inject(QueryService) private readonly queries:QueryService,
    @Inject(AccessService) private readonly access:AccessService) {
    super({busyMs:5,idleMs:1000,maxIdleMs:5000,retryMs:1500,wakeOn:{db,queue:'automation_rules'}});
  }

  protected transferFailed() {
    Logger.warn('Could not schedule an automation rule',AutomationScheduler.name);
  }

  protected async transferBatch() {
    const {rows:[pending]}=await this.db.pool.query<{waitMs:number}>(`
      SELECT greatest(0,ceil(extract(epoch FROM r.scheduled_minute-statement_timestamp())*1000))::double precision AS "waitMs"
      FROM automation_rules r WHERE ${enabledSchedule} ORDER BY r.scheduled_minute NULLS FIRST,r.id LIMIT 1`);
    if (!pending) return false;
    this.limitIdle(pending.waitMs);
    return pending.waitMs===0 && this.tick();
  }

  async tick() {
    return this.db.transaction(async tx=>{
      // The TQL result and its project references must come from the same visibility snapshot.
      await tx.client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      const {rows:[rule]}=await tx.client.query<Schedule>(`SELECT r.id,r.version,r.actor_id,r.owner_id,r.project_id,r.project_ids,r.trigger,
        r.activated_at,r.scheduled_minute,clock_timestamp() AS at,(${admittedAccount('u')}) AS active,u.sysadmin
        FROM automation_rules r JOIN users u ON u.id=r.actor_id
        WHERE ${enabledSchedule}
          AND (r.scheduled_minute IS NULL OR r.scheduled_minute<=statement_timestamp())
        ORDER BY r.scheduled_minute NULLS FIRST,r.id LIMIT 1 FOR UPDATE OF r SKIP LOCKED`);
      if (!rule) return false;
      const owner=await activeRuleOwner(tx,this.access,{id:rule.id,ownerId:rule.owner_id,projectIds:rule.project_ids});
      if (!owner) return true;
      let schedule:ReturnType<typeof parseAutomationCron>;
      try {
        schedule=parseAutomationCron(rule.trigger.cron);
      } catch (error) {
        if (!(error instanceof ApiError) || error.getStatus()!==400) throw error;
        // Legacy schedules accepted before the five-minute limit must not starve other rules.
        const {rows:[paused]}=await tx.client.query<{version:number}>(
          'UPDATE automation_rules SET enabled=false,version=version+1 WHERE id=$1 RETURNING version',[rule.id]);
        await this.failed(tx,{...rule,version:paused!.version},'schedule:invalid:'+rule.version,'AUTOMATION_SCHEDULE_INVALID');
        tx.publish({type:'automation.rule.changed',payload:{ruleId:rule.id,projectId:rule.project_id??undefined,operation:'update'}});
        return true;
      }
      const latest=schedule.latest(rule.at);
      if (latest && (rule.scheduled_minute ? latest>=rule.scheduled_minute : latest>rule.activated_at))
        await this.enqueue(tx,rule,latest,owner);
      await tx.client.query(`UPDATE automation_rules SET scheduled_minute=coalesce($2::timestamptz,'infinity') WHERE id=$1`,
        [rule.id,schedule(rule.at)]);
      return true;
    });
  }
  private async enqueue(tx:Transaction,rule:Schedule,due:Date,owner:Actor) {
    const source='schedule:'+due.toISOString();
    const context={event:'scheduled',...(rule.trigger.tql && {tql:rule.trigger.tql})};
    if (!rule.active) {
      await this.failed(tx,rule,source,'AUTOMATION_ACTOR_INACTIVE');
      return;
    }
    let items:{projectId:string|null;issueId:string|null}[];
    const actor:Actor={id:rule.actor_id,sysadmin:rule.sysadmin,sessionId:''};
    if (rule.trigger.tql?.trim()) {
      try {
        const ids=await this.queries.matchingIssues(tx.client,actor,rule.trigger.tql,rule.project_ids,null,maxScheduledIssues+1,owner);
        if (ids.length>maxScheduledIssues) {
          await this.failed(tx,rule,source,'AUTOMATION_SCHEDULE_LIMIT');
          return;
        }
        const {rows}=await tx.client.query<{projectId:string;issueId:string}>(
          'SELECT project_id AS "projectId",id AS "issueId" FROM issues WHERE id=ANY($1::uuid[])',[ids]);
        items=rows;
      } catch (error) {
        if (!(error instanceof HttpException) || error.getStatus()>=500 || [429,499].includes(error.getStatus())) throw error;
        await this.failed(tx,rule,source,'AUTOMATION_TQL_FAILED');
        return;
      }
    } else {
      // No TQL executes the rule once without a trigger issue.
      items=[{projectId:rule.project_ids?.length===1?rule.project_ids[0]!:null,issueId:null}];
    }
    if (!items.length) return;
    const {rowCount}=await tx.client.query(`INSERT INTO automation_runs(rule_id,rule_version,source,project_id,issue_id,context)
      SELECT $1,$2,$3::text || coalesce(':'||r."issueId"::text,''),r."projectId",r."issueId",$4
      FROM jsonb_to_recordset($5::jsonb) AS r("projectId" uuid,"issueId" uuid) ON CONFLICT(rule_id,source) DO NOTHING`,
    [rule.id,rule.version,source,context,JSON.stringify(items)]);
    if (rowCount) wakeWorkOnCommit(tx.client,'automation_runs');
  }

  private async failed(tx:Transaction,rule:Schedule,source:string,code:string) {
    const {rows:[run]}=await tx.client.query<{id:string}>(`INSERT INTO automation_runs(rule_id,rule_version,source,project_id,status,code)
      VALUES($1,$2,$3,$4,'failed',$5) ON CONFLICT(rule_id,source) DO NOTHING RETURNING id`,
    [rule.id,rule.version,source,rule.project_ids?.length===1?rule.project_ids[0]:null,code]);
    if (run) tx.publish({type:'automation.run.finished',payload:{ruleId:rule.id,runId:run.id,status:'failed',
      projectId:rule.project_id??undefined}});
  }
}
