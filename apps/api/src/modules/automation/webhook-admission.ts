import type {PoolClient} from 'pg';
import {ApiError} from '../../core';
import {positiveInteger} from '../../core/outbox';
import {automationQueueOwner} from './project-queue';
import {waitingForAutomationMeter} from './queue-backfill';

export class WebhookThrottled extends ApiError {
  constructor(readonly retryAfter:number,queue=false) {
    super(429,queue?'AUTOMATION_BUSY':'AUTOMATION_WEBHOOK_RATE',queue?'Webhook project queue is full':'Webhook request rate exceeded');
  }
}

async function requireRate(client:PoolClient,table:string,column:string,id:string,cap:number) {
  const {rows:[rate]}=await client.query<{full:boolean;retry:number}>(`SELECT count(*)>=$2 AS full,
    greatest(1,ceil(extract(epoch FROM min(received_at)+interval '1 minute'-statement_timestamp())))::int AS retry
    FROM (SELECT received_at FROM ${table} WHERE ${column}=$1 AND received_at>statement_timestamp()-interval '1 minute'
          ORDER BY received_at DESC LIMIT $2) recent`,[id,cap]);
  if (rate!.full) throw new WebhookThrottled(rate!.retry);
}

export function requireWebhookRuleRate(client:PoolClient,ruleId:string) {
  return requireRate(client,'automation_webhook_requests','rule_id',ruleId,
    positiveInteger('AUTOMATION_WEBHOOK_RULE_PER_MINUTE',120));
}

export function webhookQueueRemainingSql(includeUnprojected:boolean) {
  // Both branches use the same snapshot while the worker moves a run to its owner.
  const legacyQueue=includeUnprojected
    ? `UNION ALL SELECT FROM automation_runs WHERE queue_owner IS NULL AND status='queued'
       AND coalesce(project_id,'00000000-0000-0000-0000-000000000000'::uuid)=$1` : '';
  return `SELECT count(*)>$2 AS full FROM (
    SELECT FROM automation_runs WHERE queue_owner=$1 AND status='queued' ${legacyQueue}
    LIMIT ($2+1)
  ) waiting`;
}

export async function reserveWebhookAdmission(client:PoolClient,ruleId:string,key:string,targets:Iterable<string|null>,limited:boolean) {
  const owners=new Map<string,number>();
  for(const project of targets) {
    const owner=automationQueueOwner(project);
    owners.set(owner,(owners.get(owner)??0)+1);
  }
  const projectCap=positiveInteger('AUTOMATION_WEBHOOK_PROJECT_PER_MINUTE',240);
  const queueCap=positiveInteger('AUTOMATION_WEBHOOK_PROJECT_QUEUE',256);
  const ordered=[...owners.keys()].sort();
  const pendingSql=webhookQueueRemainingSql(!limited && ordered.length>0 && await waitingForAutomationMeter(client));
  for(const owner of ordered) {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('automation.webhook.project'),hashtext($1))",[owner]);
    await requireRate(client,'automation_webhook_project_requests','queue_owner',owner,projectCap);
    if (limited) continue;
    const remaining=queueCap-owners.get(owner)!;
    if (remaining<0) throw new WebhookThrottled(1,true);
    const {rows:[pending]}=await client.query<{full:boolean}>(pendingSql,[owner,remaining]);
    if (pending!.full) throw new WebhookThrottled(1,true);
  }
  await client.query('INSERT INTO automation_webhook_requests(rule_id,delivery_id) VALUES($1,$2)',[ruleId,key]);
  await client.query(`INSERT INTO automation_webhook_project_requests(queue_owner,rule_id,delivery_id)
    SELECT owner,$1,$2 FROM unnest($3::uuid[]) AS owner`,[ruleId,key,ordered]);
}
