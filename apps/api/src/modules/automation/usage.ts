import {Inject,Injectable} from '@nestjs/common';
import {type automationLimitsSchema,type automationProjectLimitsSchema,type automationProjectUsageSchema,
  type automationUsageSchema,type Actor} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import type {z} from 'zod';
import {AccessService,ApiError,Database,type Transaction} from '../../core';
import {positiveInteger} from '../../core/outbox';
import {requireLiveMutationToken} from '../../core/token-admission';
import {automationQueueOwner} from './project-queue';
import {pendingLegacyExecutionsSql} from './queue-backfill';

type Usage = z.infer<typeof automationUsageSchema>;
type ProjectUsage = z.infer<typeof automationProjectUsageSchema>;
type Connection = Pick<PoolClient,'query'>;
const month = "date_trunc('month',transaction_timestamp() AT TIME ZONE 'UTC')::date";
export const executionLimit = () => new ApiError(409,'AUTOMATION_LIMIT','Monthly automation execution limit reached');
const changed = () => new ApiError(409,'AUTOMATION_LIMITS_CHANGED','Automation limits have changed. Reload the settings and try again.');
function defaultProjectLimit() {
  return process.env.AUTOMATION_PROJECT_MONTHLY_LIMIT
    ? positiveInteger('AUTOMATION_PROJECT_MONTHLY_LIMIT',1) : null;
}

@Injectable()
export class AutomationUsage {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService) {}

  async current(client:Connection=this.db.pool) {
    const {usage,legacyExecutions}=await this.siteUsage(client);
    return {...usage,executions:usage.executions+legacyExecutions};
  }

  private async siteUsage(client:Connection,forAdmission=false,includeLegacy=true) {
    const legacy=includeLegacy ? pendingLegacyExecutionsSql() : '0';
    const {rows:[row]} = await client.query<Usage & {legacyExecutions:number}>(`
      SELECT l.monthly_limit AS "monthlyLimit",l.version,${month}::text AS month,
        coalesce(u.steps,0)::float8 AS steps,coalesce(u.executions,0)::float8 AS executions,coalesce(u.threshold,0) AS threshold,
        (CASE WHEN NOT $1::boolean OR l.monthly_limit IS NOT NULL THEN ${legacy} ELSE 0 END)::float8 AS "legacyExecutions"
      FROM automation_limits l LEFT JOIN automation_usage u ON u.month=${month}`,[forAdmission]);
    const {legacyExecutions,...usage}=row!;
    return {usage,legacyExecutions};
  }

  async project(projectId:string,client:Connection=this.db.pool) {
    const {usage,legacyExecutions}=await this.projectUsage(projectId,client);
    return {...usage,executions:usage.executions+legacyExecutions};
  }

  private async projectUsage(projectId:string,client:Connection,forAdmission=false) {
    const defaultMonthlyLimit=defaultProjectLimit();
    const effectiveLimit='CASE WHEN coalesce(l.inherit,true) THEN $2::int ELSE l.monthly_limit END';
    const {rows:[row]}=await client.query<Omit<ProjectUsage,'defaultMonthlyLimit'|'limitExhausted'> & {
      legacyExecutions:number;totalExecutions:number;
    }>(`
      SELECT m.month::text,coalesce(l.inherit,true) AS inherit,coalesce(l.version,0) AS version,
        ${effectiveLimit} AS "monthlyLimit",coalesce(u.executions,0)::float8 AS "totalExecutions",
        coalesce(greatest(u.executions-u.private_comment_executions,0),0)::float8 AS executions,
        (CASE WHEN NOT $3::boolean OR (${effectiveLimit}) IS NOT NULL
          THEN ${pendingLegacyExecutionsSql('$1')} ELSE 0 END)::float8 AS "legacyExecutions"
      FROM (SELECT ${month} AS month) m
      LEFT JOIN automation_project_limits l ON l.project_id=$1
      LEFT JOIN automation_project_usage u ON u.month=m.month AND u.queue_owner=$1`,[projectId,defaultMonthlyLimit,forAdmission]);
    const {legacyExecutions,totalExecutions,...usage}=row!;
    const limitExhausted=usage.monthlyLimit!==null && totalExecutions+legacyExecutions>=usage.monthlyLimit;
    return {usage:{...usage,defaultMonthlyLimit,limitExhausted},legacyExecutions};
  }

  async configure(actor:Actor,input:z.infer<typeof automationLimitsSchema>) {
    return this.db.transaction(async tx=>{
      await this.access.lockPermissionChanges(tx.client,'shared');
      if (!await this.access.can(actor,'automation.admin',{},tx.client,'write'))
        throw new ApiError(403,'FORBIDDEN','Permission denied');
      await requireLiveMutationToken(tx.client,actor);
      const result=await tx.client.query(`UPDATE automation_limits SET monthly_limit=$1,version=version+1
        WHERE version=$2`,[input.monthlyLimit,input.version]);
      if (!result.rowCount) throw changed();
      const usage=await this.current(tx.client);
      const threshold=await this.notifyThreshold(tx,usage);
      tx.publish({type:'automation.limits.changed',payload:{monthlyLimit:usage.monthlyLimit,version:usage.version}});
      return {...usage,threshold};
    });
  }

  async configureProject(actor:Actor,projectId:string,input:z.infer<typeof automationProjectLimitsSchema>) {
    return this.db.transaction(async tx=>{
      await this.access.lockPermissionChanges(tx.client,'shared');
      await this.access.requireProject(actor,'automation.manage',projectId,tx.client,undefined,'write');
      await requireLiveMutationToken(tx.client,actor,projectId);
      const result=await tx.client.query(`INSERT INTO automation_project_limits(project_id,monthly_limit,inherit,version)
        SELECT $1,$2,$3,1 WHERE $4::int=0 OR EXISTS(SELECT FROM automation_project_limits WHERE project_id=$1)
        ON CONFLICT(project_id) DO UPDATE SET monthly_limit=excluded.monthly_limit,inherit=excluded.inherit,
          version=automation_project_limits.version+1 WHERE automation_project_limits.version=$4`,
      [projectId,input.monthlyLimit,input.inherit,input.version]);
      if (!result.rowCount) throw changed();
      const usage=await this.project(projectId,tx.client);
      tx.publish({type:'automation.limits.changed',payload:{
        projectId,monthlyLimit:usage.monthlyLimit,inherit:usage.inherit,version:usage.version,
      }});
      return usage;
    });
  }

  async canStart(tx:Transaction,projectId:string|null) {
    // Keep the site policy stable until charging. A project with no saved override uses the inherited value.
    await tx.client.query('SELECT FROM automation_limits FOR SHARE');
    const {usage,legacyExecutions}=await this.siteUsage(tx.client,true);
    if (usage.monthlyLimit!==null && usage.executions+legacyExecutions>=usage.monthlyLimit) return false;
    if (!projectId) return true;
    const project=await this.projectUsage(projectId,tx.client,true);
    return !project.usage.limitExhausted;
  }

  async tryCharge(tx:Transaction,steps:number,projectId:string|null,newExecution:boolean) {
    if (!steps) return true;
    await tx.client.query('SELECT FROM automation_limits FOR SHARE');
    // The worker's repeatable-read snapshot keeps a charge from moving between
    // the legacy rows and the stored counters between this read and the writes.
    const {usage,legacyExecutions}=await this.siteUsage(tx.client,true,newExecution);
    const siteRemaining=usage.monthlyLimit===null ? null : usage.monthlyLimit-legacyExecutions;
    const owner=automationQueueOwner(projectId);
    if (newExecution) {
      await tx.client.query(`INSERT INTO automation_project_usage(month,queue_owner,executions)
        VALUES($1,$2,0) ON CONFLICT DO NOTHING`,[usage.month,owner]);
      if (projectId) {
        const {usage:{monthlyLimit},legacyExecutions}=await this.projectUsage(projectId,tx.client,true);
        const remaining=monthlyLimit===null ? null : monthlyLimit-legacyExecutions;
        const {rows:[counter]}=await tx.client.query<{full:boolean}>(`SELECT executions>=$3 AS full FROM automation_project_usage
          WHERE month=$1 AND queue_owner=$2 FOR UPDATE`,[usage.month,owner,remaining]);
        if (counter!.full) return false;
      }
    }
    const {rows:[updated]}=await tx.client.query<{executions:number;threshold:number}>(`
      INSERT INTO automation_usage(month,steps,executions)
      SELECT $1,$2,$3 WHERE $3::bigint=0 OR $4::bigint IS NULL OR $3<=$4
      ON CONFLICT(month) DO UPDATE SET steps=automation_usage.steps+excluded.steps,
        executions=automation_usage.executions+excluded.executions
        WHERE excluded.executions=0 OR $4 IS NULL OR automation_usage.executions+excluded.executions<=$4
      RETURNING executions::float8 AS executions,threshold`,[usage.month,steps,Number(newExecution),siteRemaining]);
    if (!updated) return false;
    if (newExecution) {
      await tx.client.query(`UPDATE automation_project_usage SET executions=executions+1
        WHERE month=$1 AND queue_owner=$2`,[usage.month,owner]);
      await this.notifyThreshold(tx,{...usage,...updated,executions:updated.executions+legacyExecutions});
    }
    return true;
  }

  private async notifyThreshold(tx:Transaction,usage:Usage) {
    if (usage.monthlyLimit===null || usage.monthlyLimit===0) return usage.threshold;
    let latest=usage.threshold;
    for (const threshold of [80,100]) {
      if (usage.executions*100<usage.monthlyLimit*threshold) break;
      if (threshold<=latest) continue;
      const {rowCount}=await tx.client.query(`UPDATE automation_usage SET threshold=$2 WHERE month=$1 AND threshold<$2`,
        [usage.month,threshold]);
      if (rowCount) {
        latest=threshold;
        tx.publish({type:'automation.usage.threshold',payload:{month:usage.month,threshold}});
      }
    }
    return latest;
  }
}
