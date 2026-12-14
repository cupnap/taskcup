import { planOperationSchema, type Actor, type StoredWebhookPayload, type WebhookObject } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import type { AccessService } from '../../core';
import { planVisible } from '../plans';
import type { PublicEventReference } from './payload';

export async function featureWebhookObjects(client:PoolClient,actor:Actor,job:PublicEventReference,access:AccessService):
  Promise<WebhookObject[]> {
  if (job.event_type === 'plans.changed') {
    if (actor.guest || job.project_id) return [];
    const {rows} = await client.query<{id:string;operation:string}>(
      `SELECT p.id,target.operation FROM jsonb_to_recordset($1::jsonb) AS target("planId" uuid,operation text)
       JOIN plans p ON p.id=target."planId" WHERE ${planVisible('$2',"target.operation='deleted'")}`,
      [JSON.stringify(job.targets),actor.id],
    );
    return rows.flatMap(({id,operation}) => {
      const valid = planOperationSchema.safeParse(operation);
      return valid.success ? [{kind:'plan',id,operation:valid.data}] : [];
    });
  }
  if (job.event_type === 'import.completed') {
    const projectId = job.project_id ?? undefined;
    const allowed = projectId
      ? await access.can(actor,'import.project',{projectId},client,'read')
      : await access.can(actor,'import.system',{},client,'read');
    return allowed ? job.targets.flatMap(({jobId,importStatus}) => jobId && importStatus
      ? [{kind:'import-job',id:jobId,projectId,status:importStatus}] : []) : [];
  }
  if (job.event_type === 'push.policy.changed') {
    if (!await access.can(actor,'push.admin',{},client,'read')) return [];
    return job.targets.flatMap(({version}) => version ? [{kind:'push-policy', version}] : []);
  }
  return [];
}

export async function visiblePlanObjects(db:Pick<PoolClient,'query'>,access:AccessService,readers:readonly Actor[],event:StoredWebhookPayload) {
  const allowed = event.objects.filter(object => object.kind === 'plan');
  if (!allowed.length) return [];
  for (const actor of readers)
    if (actor.guest || !await access.can(actor,'plans.view',{},db,'read')) return [];
  const params:unknown[] = [JSON.stringify(allowed)];
  const predicates = readers.map(actor => planVisible('$' + params.push(actor.id), "target.operation='deleted'"));
  const {rows} = await db.query<{id:string;operation:string}>(
    `SELECT p.id,target.operation FROM jsonb_to_recordset($1::jsonb) AS target(id uuid,operation text)
      JOIN plans p ON p.id=target.id WHERE ${predicates.join(' AND ')}`, params,
  );
  const readable = new Set(rows.map(({id,operation}) => id + '/' + operation));
  return allowed.filter(({id,operation}) => readable.has(id + '/' + operation));
}
