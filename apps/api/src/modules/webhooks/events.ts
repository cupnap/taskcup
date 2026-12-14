import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { projectFanoutEventNames, securitySystemWebhookEvents, webhookEventSchema, type DeliveredEvent } from '@taskcup/shared';
import { Database, EventBus } from '../../core';
import {enqueueBulkWebhooks} from './bulk-events';
import {webhookDeliveryWork} from './claim';
import {oauthWebhookLive} from './oauth-lease';

// These events can produce deliveries of a different type or to another project.
const projectionTypes = new Set<string>([
  ...projectFanoutEventNames, 'workflow.transition.webhook', 'bulk.completed',
  'issue-ops.bulk.created', 'rest.bulk.created', 'rest.rank.changed', 'issue-ops.bulk.archived',
]);
type DeliveryScope = {type:string; project_id:string|null};
const scopeKey = ({type,project_id}:DeliveryScope) => type + '/' + (project_id ?? '');

function deliveryScope(event:DeliveredEvent):DeliveryScope|null {
  if (projectionTypes.has(event.type) || ('movedFrom' in event.payload && event.payload.movedFrom)) return null;
  const project_id = 'projectId' in event.payload && typeof event.payload.projectId === 'string'
    ? event.payload.projectId : null;
  return {type:event.type,project_id};
}

// Shared by durable consumers. Persist only documented public object references.
export const publicTargetSql = `CASE WHEN e.type='workflow.transition.event' THEN jsonb_build_object(
                   'issueId',e.payload->'issueId','workflowEvents',e.payload->'names')
                 WHEN e.type IN ('admin-settings.changed','policies.settings.changed','teams.hierarchy.changed','mcp.settings.changed','audit.settings.changed','push.policy.changed') THEN jsonb_build_object('version',e.payload->'version')
                 WHEN e.type='audit.entry.recorded' THEN jsonb_build_object('auditId',e.payload->'id',
                   'area',e.payload->'area','action',e.payload->'action','outcome',e.payload->'outcome')
                 WHEN e.type='security-detect.alert.changed' THEN jsonb_build_object('alertId',e.payload->'id',
                   'detection',e.payload->'kind','severity',e.payload->'severity','alertStatus',e.payload->'status')
                 WHEN e.type='security-detect.rule.changed' THEN jsonb_build_object('ruleId',e.payload->'id','operation',e.payload->'operation')
                 WHEN e.type='security-detect.retroscan.changed' THEN jsonb_build_object('retroscanId',e.payload->'id','state',e.payload->'state')
                 WHEN e.type='projects.migration.completed' THEN jsonb_build_object(
                   'jobId',e.payload->'jobId','targetProjectId',e.payload->'targetProjectId','count',e.payload->'count')
                 WHEN e.type='plans.changed' THEN jsonb_build_object('planId',e.payload->'planId','operation',e.payload->'operation')
                 WHEN e.type LIKE 'goals.home.%' THEN jsonb_build_object('homeProjectId',e.payload->'homeProjectId','operation',e.payload->'operation','updateId',e.payload->'updateId')
                 WHEN e.type IN ('mail.template.changed','mail.project-template.changed') THEN jsonb_build_object(
                   'kind',e.payload->'kind','language',e.payload->'language','version',e.payload->'version',
                   'configured',e.payload->'configured','templateEvent',e.payload->'event')
                 WHEN e.type='notification.event.changed' THEN jsonb_build_object('eventId',e.payload->'eventId','operation',e.payload->'operation')
                 WHEN e.type='notification.event.emitted' THEN jsonb_build_object('eventId',e.payload->'eventId','issueId',e.payload->'issueId')
                 WHEN e.type='dashboard.system.changed' THEN jsonb_build_object('dashboardId',e.payload->'dashboardId')
                 WHEN e.type='policies.guest.changed' THEN jsonb_build_object('userId',e.payload->'userId')
                 WHEN e.type='projects.category.changed' THEN
                   jsonb_build_object('categoryId',e.payload->'categoryId','operation',e.payload->'operation')
                 WHEN e.type='projects.shortcut.changed' THEN
                   jsonb_build_object('shortcutId',e.payload->'shortcutId','operation',e.payload->'operation')
                 WHEN e.type LIKE 'site-export.%' THEN jsonb_build_object(
                  'backupId',e.payload->'id','format',e.payload->'format','state',e.payload->'state',
                  'enabled',e.payload->'enabled','sandbox',e.payload->'sandbox','jobId',e.payload->'jobId',
                  'mode',e.payload->'mode','version',e.payload->'version')
                 WHEN e.type LIKE 'observability.%' THEN jsonb_build_object(
                  'observabilityId',e.payload->'id','check',e.payload->'check','severity',e.payload->'severity',
                  'state',e.payload->'state','component',e.payload->'component','level',e.payload->'level')
                 WHEN e.type LIKE 'oauth.%' THEN jsonb_build_object('clientId',e.payload->'clientId','userId',e.payload->'userId')
                 WHEN e.type IN ('chat.subscription.changed','chat.installation.changed') THEN
                   jsonb_build_object('chatId',e.payload->'id','operation',e.payload->'operation')
                 WHEN e.type LIKE 'forms.%' THEN jsonb_build_object('formId',e.payload->'formId','templateId',e.payload->'templateId',
                   'issueId',e.payload->'issueId','operation',e.payload->'operation','formStatus',e.payload->'status')
                 WHEN e.type='automation.limits.changed' THEN jsonb_build_object(
                   'projectId',e.payload->'projectId','monthlyLimit',e.payload->'monthlyLimit',
                   'unlimited',e.payload->'monthlyLimit'='null'::jsonb,'inherit',e.payload->'inherit','version',e.payload->'version')
                 WHEN e.type='ai-agents.profile.changed' THEN
                   jsonb_build_object('agentId',e.payload->'id','operation',e.payload->'operation')
                 WHEN e.type LIKE 'automation.%' THEN jsonb_build_object('ruleId',e.payload->'ruleId','ruleIds',e.payload->'ruleIds','runId',e.payload->'runId',
                   'issueId',e.payload->'issueId','operation',e.payload->'operation','status',e.payload->'status',
                   'month',e.payload->'month','threshold',e.payload->'threshold')
                 WHEN e.type LIKE 'sso.%' THEN jsonb_build_object(
                  'ssoId',e.payload->'id','ssoKind',e.payload->'kind','userId',e.payload->'userId','providerId',e.payload->'providerId')
                 WHEN e.type='identity.account.changed' THEN jsonb_build_object('userId',e.payload->'userId','operation',e.payload->'operation')
                 WHEN e.type='permission-directory.changed' THEN jsonb_build_object(
                   'directoryId',e.payload->'id','resource',e.payload->'kind','operation',e.payload->'operation')
                 WHEN e.type='report.saved.changed' THEN jsonb_build_object(
                   'reportId',e.payload->'reportId','operation',e.payload->'operation')
                 WHEN e.type='query.filters.changed' THEN jsonb_build_object(
                   'filterId',e.payload->'filterId','operation',e.payload->'operation')
                 WHEN e.type='query.filter-subscriptions.changed' THEN jsonb_build_object(
                   'filterId',e.payload->'filterId','subscriptionId',e.payload->'subscriptionId','operation',e.payload->'operation')
                 WHEN e.type='access-requests.invited' THEN jsonb_build_object('count',e.payload->'count')
                 WHEN e.type='plugins.request.changed' THEN jsonb_build_object('requestId',e.payload->'requestId','operation',e.payload->'operation')
                 WHEN e.type='plugins.deployment.changed' THEN jsonb_build_object(
                   'installationId',e.payload->'installationId','environment',e.payload->'environment','operation',e.payload->'operation')
                 WHEN e.type='access-requests.resolved' THEN jsonb_build_object(
                   'requestId',e.payload->'requestId','issueId',e.payload->'issueId','operation',e.payload->'operation')
                 WHEN e.type='screens.catalogue.changed' THEN jsonb_build_object(
                   'configurationId',e.payload->'configurationId','screenKind',e.payload->'kind','operation',e.payload->'operation')
                 WHEN e.type='screens.project.changed' THEN jsonb_build_object('typeId',e.payload->'typeId','operation',e.payload->'operation')
                 WHEN e.type='import.completed' THEN jsonb_build_object('jobId',e.payload->'jobId','importStatus',e.payload->'status')
                 ELSE jsonb_build_object(
                  'issueId',e.payload->'issueId','archived',e.payload->'archived','movedFrom',e.payload->'movedFrom',
                  'jobId',e.payload->'jobId','typeId',e.payload->'typeId','sprintId',e.payload->'sprintId',
                  'commentId',e.payload->'commentId','commentAccess',e.payload->'commentAccess','commentNextAccess',e.payload->'commentNextAccess',
                  'pinned',e.payload->'pinned','reaction',e.payload->'reaction','reacted',e.payload->'reacted','worklogId',e.payload->'worklogId','boardId',e.payload->'boardId','versionId',e.payload->'versionId',
                  'version',e.payload->'version','boardFilterId',e.payload->'boardFilterId','attachmentId',e.payload->'attachmentId',
                  'attachmentIds',e.payload->'attachmentIds','templateId',e.payload->'templateId',
                  'configurationId',e.payload->'configurationId','configuration',e.payload->'kind',
                  'fieldId',e.payload->'fieldId','contextId',e.payload->'contextId','schemeId',e.payload->'schemeId',
                  'operation',e.payload->'operation','linkId',e.payload->'linkId','typeSchemeId',e.payload->'typeSchemeId',
                  'prioritySchemeId',e.payload->'prioritySchemeId',
                  'componentId',e.payload->'componentId','targetId',e.payload->'targetId','teamId',e.payload->'teamId',
                  'goalId',e.payload->'goalId','updateId',e.payload->'updateId','categoryId',e.payload->'categoryId',
                  'approvalId',e.payload->'approvalId','approvalState',e.payload->'state',
                  'relatedIssueIds',e.payload->'relatedIssueIds') END`;

@Injectable()
export class WebhookEvents implements OnModuleInit, OnModuleDestroy {
  private unsubscribe?: () => void;

  constructor(@Inject(Database) private readonly db: Database, @Inject(EventBus) private readonly bus: EventBus) {}

  onModuleInit() {
    this.unsubscribe = this.bus.subscribe((event, signal) => this.enqueue(event, signal),
      {mode:'durable', name:'webhooks.enqueue', fromBeginning:true,
        batch:{size:64,handle:(events,signal)=>this.enqueueWindow(events,signal)}});
  }

  onModuleDestroy() {
    this.unsubscribe?.();
  }

  private async enqueueWindow(events:readonly DeliveredEvent[],signal:AbortSignal) {
    const pending = events.filter(event=>event.type==='workflow.transition.webhook' || webhookEventSchema.safeParse(event.type).success)
      .map(event=>({event,scope:deliveryScope(event)}));
    const scopes = new Map<string,DeliveryScope>();
    for (const {scope} of pending) if (scope) scopes.set(scopeKey(scope),scope);
    const configured = await this.configuredScopes([...scopes.values()]);
    // Enrollment still resolves the live subscriptions and takes the usual locks.
    for (const {event,scope} of pending) {
      signal.throwIfAborted();
      if (!scope || configured.has(scopeKey(scope))) await this.enqueue(event,signal);
    }
  }

  private async configuredScopes(scopes:DeliveryScope[]) {
    if (!scopes.length) return new Set<string>();
    const {rows} = await this.db.pool.query<DeliveryScope>(`
      SELECT scope.type,scope.project_id FROM unnest($1::text[],$2::uuid[]) scope(type,project_id)
      WHERE EXISTS (SELECT FROM webhook_subscriptions s
        WHERE s.state='active' AND s.project_id IS NULL AND scope.type=ANY(s.events))
      OR EXISTS (SELECT FROM webhook_subscriptions s
        WHERE s.state='active' AND s.project_id=scope.project_id AND scope.type=ANY(s.events))`,
    [scopes.map(scope=>scope.type),scopes.map(scope=>scope.project_id)]);
    return new Set(rows.map(scopeKey));
  }

  private async enqueueWorkflowDelivery(eventId: string) {
    const {rowCount} = await this.db.pool.query(
      `WITH anchor AS MATERIALIZED (
         SELECT id,created_at,writer_xid,(payload->>'projectId')::uuid AS project_id,
           (payload->>'actorId')::uuid AS actor_id,(payload->>'issueId')::uuid AS issue_id,
           (payload->>'subscriptionId')::uuid AS subscription_id,payload->>'scope' AS scope
         FROM outbox_events WHERE id=$1 AND type='workflow.transition.webhook' FOR KEY SHARE
       ), subscriber AS MATERIALIZED (
         SELECT s.id,s.queue_generation FROM webhook_subscriptions s JOIN anchor a ON a.subscription_id=s.id
         WHERE s.state='active' AND s.deleted_at IS NULL AND s.created_at<=a.created_at
           AND s.oauth_grant_id IS NULL AND s.plugin_installation_id IS NULL
           AND ((a.scope='project' AND s.project_id=a.project_id) OR (a.scope='system' AND s.project_id IS NULL))
         FOR UPDATE OF s
       ), enrolled AS (
         INSERT INTO webhook_delivery_dedup(subscription_id,event_id)
         SELECT s.id,a.id FROM subscriber s CROSS JOIN anchor a
         ON CONFLICT DO NOTHING RETURNING subscription_id
       )
       INSERT INTO webhook_deliveries(subscription_id,event_id,event_type,event_at,project_id,actor_id,targets,
         issue_ids,source_xid,queue_generation)
       SELECT s.id,a.id,'workflow.transition.webhook',a.created_at,a.project_id,a.actor_id,
         jsonb_build_array(jsonb_build_object('issueId',a.issue_id)),ARRAY[a.issue_id],a.writer_xid,s.queue_generation
       FROM enrolled d JOIN subscriber s ON s.id=d.subscription_id CROSS JOIN anchor a
       ON CONFLICT (subscription_id,event_id) WHERE replay_of IS NULL DO NOTHING`,
      [eventId],
    );
    if (rowCount) this.db.wakeWork(webhookDeliveryWork);
  }

  async enqueue(event: DeliveredEvent, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (event.type === 'workflow.transition.webhook') {
      await this.enqueueWorkflowDelivery(event.id);
      return;
    }
    if (!webhookEventSchema.safeParse(event.type).success) return;
    if (event.type==='devops.changed' && !event.payload.captures.some(capture=>capture.issueIds.length)) return;
    if (event.type === 'bulk.completed') {
      if (await enqueueBulkWebhooks(this.db.pool,event,publicTargetSql)) this.db.wakeWork(webhookDeliveryWork);
      return;
    }
    // Existing subscribers still get individual domain events. Public webhooks
    // coalesce objects of one type, project and actor in a single transaction.
    const sameFanout = (alias: string) => {
      const projects = `coalesce(${alias}.payload->'projectIds','[]'::jsonb)`;
      return `(a.type<>ALL($2::text[]) OR (a.project_ids @> ${projects} AND a.project_ids <@ ${projects}))
        AND (${alias}.payload#>>'{movedFrom,projectId}') IS NOT DISTINCT FROM a.source_project::text`;
    };
    const {rowCount} = await this.db.pool.query(
      `WITH anchor AS MATERIALIZED (
         SELECT e.id,e.type,e.writer_xid,e.position,e.created_at,e.payload,(e.payload->>'projectId')::uuid AS project_id,
                (e.payload#>>'{movedFrom,projectId}')::uuid AS source_project,
                CASE WHEN e.type='issue-ops.bulk.archived' THEN (e.payload->>'jobId')::uuid END AS archive_job,
                (e.payload->>'actorId')::uuid AS actor_id,coalesce(e.payload->'projectIds','[]'::jsonb) AS project_ids
         FROM outbox_events e WHERE e.id=$1 FOR KEY SHARE OF e
       ), subscribers AS MATERIALIZED (
         SELECT s.id,s.queue_generation,s.events,coalesce(a.project_id,s.project_id) AS project_id,
           coalesce(s.project_id=a.source_project,false) AS departure
         FROM webhook_subscriptions s CROSS JOIN anchor a
         WHERE s.state='active'
           AND (s.oauth_grant_id IS NULL OR (${oauthWebhookLive} AND s.oauth_started_at<=a.created_at))
           AND (a.type<>ALL($3::text[]) OR
             (a.project_id IS NULL AND s.project_id IS NULL AND s.plugin_installation_id IS NULL AND s.oauth_grant_id IS NULL))
           AND (a.type<>'access-requests.resolved' OR s.project_id IS NOT NULL)
           AND s.created_at<=a.created_at
           AND (
             ((s.project_id IS NULL OR s.project_id=a.project_id OR
                 (a.type=ANY($2::text[]) AND a.project_ids ? s.project_id::text))
               AND (a.type=ANY(s.events)
                 OR (a.type IN ('issue-ops.bulk.created','rest.bulk.created') AND 'issue.created'=ANY(s.events))
                 OR (a.type='rest.rank.changed' AND 'issue.updated'=ANY(s.events))
                 OR (a.type='issue-ops.bulk.created' AND a.payload ? 'approvals' AND 'workflow.approval.required'=ANY(s.events))
                 OR (a.type='issue-ops.bulk.archived' AND 'issue.updated'=ANY(s.events))))
             OR (s.project_id=a.source_project AND s.events && ARRAY['issue.deleted','issue.updated'])
           )
           AND (a.type<>'observability.export.changed' OR EXISTS (
             SELECT FROM observability_exports x WHERE x.id=(a.payload->>'id')::uuid AND x.owner_id=s.actor_id
           ))
         ORDER BY s.id FOR UPDATE OF s
       ), targets AS (
         SELECT jsonb_agg(jsonb_strip_nulls((${publicTargetSql}) ||
                  CASE WHEN issue.id IS NULL THEN '{}'::jsonb
                    ELSE jsonb_build_object('issueId',issue.id,'issueProjectId',e.payload->'issueProjects'->issue.id,'approvalId',e.payload->'approvals'->issue.id) END ||
                  CASE WHEN devops.item IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('development',
                    jsonb_build_object('id',devops.item->'id','kind',devops.item->'kind',
                      'deleted',devops.item->'deleted','status',devops.item->'status')) END)
                  ORDER BY e.position,devops.ordinal,issue.ordinal)
                  FILTER (WHERE a.type<>'devops.changed' OR issue.id IS NOT NULL) AS objects,
                coalesce(array_agg(DISTINCT coalesce(issue.id,e.payload->>'issueId')::uuid)
                  FILTER (WHERE issue.id IS NOT NULL OR e.payload ? 'issueId'),'{}') AS issues
         FROM anchor a JOIN outbox_events e ON e.writer_xid=a.writer_xid AND e.type=a.type
           AND (a.type<>'observability.export.changed' OR e.id=a.id)
           AND e.payload->>'projectId' IS NOT DISTINCT FROM a.project_id::text
           AND e.payload->>'actorId' IS NOT DISTINCT FROM a.actor_id::text AND ${sameFanout('e')}
         LEFT JOIN LATERAL jsonb_array_elements(
           CASE WHEN a.type='devops.changed' THEN e.payload->'captures' ELSE '[]'::jsonb END
         ) WITH ORDINALITY devops(item,ordinal) ON true
         LEFT JOIN LATERAL jsonb_array_elements_text(
           CASE WHEN a.type IN ('issue-ops.bulk.created','rest.bulk.created','rest.rank.changed') THEN e.payload->'issueIds'
             WHEN a.type='devops.changed' THEN devops.item->'issueIds' ELSE '[]'::jsonb END
         ) WITH ORDINALITY issue(id,ordinal) ON true
         WHERE EXISTS (SELECT FROM subscribers) AND (a.type='observability.export.changed' OR NOT EXISTS (
           SELECT FROM outbox_events previous WHERE previous.writer_xid=a.writer_xid AND previous.position<a.position
             AND previous.type=a.type AND previous.payload->>'projectId' IS NOT DISTINCT FROM a.project_id::text
             AND previous.payload->>'actorId' IS NOT DISTINCT FROM a.actor_id::text AND ${sameFanout('previous')}
         ))
       ), archive_groups AS MATERIALIZED (
         SELECT writer,batch,
           array_agg(issue_id ORDER BY issue_id) AS issues,
           jsonb_agg(jsonb_build_object('issueId',issue_id,'archived',true) ORDER BY issue_id) AS objects
         FROM (
           SELECT h.webhook_writer AS writer,h.issue_id,
             (row_number() OVER (PARTITION BY h.webhook_writer ORDER BY h.issue_id)-1)/50 AS batch
           FROM anchor a JOIN issue_history h ON h.archive_job_id=a.archive_job
           WHERE EXISTS (SELECT FROM subscribers s WHERE 'issue.updated'=ANY(s.events))
         ) changes
         GROUP BY writer,batch
       ), enrolled AS (
         INSERT INTO webhook_delivery_dedup(subscription_id,event_id)
         SELECT s.id,a.id FROM subscribers s CROSS JOIN anchor a CROSS JOIN targets t WHERE t.objects IS NOT NULL
         ON CONFLICT DO NOTHING RETURNING subscription_id
       )
       INSERT INTO webhook_deliveries(subscription_id,event_id,event_type,event_at,project_id,actor_id,targets,issue_ids,source_xid,queue_generation)
       SELECT s.id,v.id,v.type,a.created_at,v.project_id,a.actor_id,v.objects,v.issues,v.writer,s.queue_generation
       FROM enrolled d JOIN subscribers s ON s.id=d.subscription_id CROSS JOIN anchor a CROSS JOIN targets t
       CROSS JOIN LATERAL (
         SELECT t.objects,t.issues,s.project_id WHERE a.type<>'rest.bulk.created'
         UNION ALL
         SELECT jsonb_agg(item ORDER BY ordinal),array_agg((item->>'issueId')::uuid ORDER BY ordinal),(item->>'issueProjectId')::uuid
         FROM jsonb_array_elements(t.objects) WITH ORDINALITY entry(item,ordinal)
         WHERE a.type='rest.bulk.created' AND (s.project_id IS NULL OR (item->>'issueProjectId')::uuid=s.project_id)
         GROUP BY item->>'issueProjectId'
       ) scoped
       CROSS JOIN LATERAL (
         SELECT CASE WHEN a.type='rest.bulk.created' AND s.project_id IS NULL
             THEN md5(a.id::text||':project:'||scoped.project_id::text)::uuid ELSE a.id END AS id,
           a.type,scoped.project_id,scoped.objects,scoped.issues,a.writer_xid AS writer,0::bigint AS ordinal
         WHERE NOT s.departure AND a.type=ANY(s.events)
         UNION ALL
         SELECT md5(a.id::text||':'||(item->>'issueId'))::uuid,'issue.created',
           coalesce((item->>'issueProjectId')::uuid,s.project_id),jsonb_build_array(item),
           ARRAY[(item->>'issueId')::uuid],a.writer_xid,ordinal
         FROM jsonb_array_elements(scoped.objects) WITH ORDINALITY entry(item,ordinal)
         WHERE a.type IN ('issue-ops.bulk.created','rest.bulk.created') AND 'issue.created'=ANY(s.events)
         UNION ALL
         SELECT md5(a.id::text||':updated')::uuid,'issue.updated',s.project_id,scoped.objects,scoped.issues,a.writer_xid,1::bigint
         WHERE a.type='rest.rank.changed' AND 'issue.updated'=ANY(s.events)
         UNION ALL
         SELECT md5(a.id::text||':approval:required')::uuid,'workflow.approval.required',s.project_id,
           approvals.objects,approvals.issues,a.writer_xid,51::bigint
         FROM LATERAL (
           SELECT jsonb_agg(item ORDER BY ordinal) AS objects,array_agg((item->>'issueId')::uuid ORDER BY ordinal) AS issues
           FROM jsonb_array_elements(t.objects) WITH ORDINALITY entry(item,ordinal)
           WHERE item ? 'approvalId' HAVING count(*)>0
         ) approvals
         WHERE a.type='issue-ops.bulk.created' AND 'workflow.approval.required'=ANY(s.events)
         UNION ALL
         SELECT md5(a.id::text||':departure:'||event_type)::uuid,event_type,a.source_project,t.objects,t.issues,a.writer_xid,ordinal
         FROM unnest(ARRAY['issue.deleted','issue.updated']) WITH ORDINALITY departure(event_type,ordinal)
         WHERE s.departure AND event_type=ANY(s.events)
         UNION ALL
         SELECT md5(a.id::text||':archive:'||g.writer::text||':'||g.batch)::uuid,
           'issue.updated',s.project_id,g.objects,g.issues,g.writer,g.batch+1
         FROM archive_groups g
         WHERE a.type='issue-ops.bulk.archived' AND 'issue.updated'=ANY(s.events)
       ) v
       ORDER BY s.id,v.project_id,v.ordinal
       ON CONFLICT (subscription_id,event_id) WHERE replay_of IS NULL DO NOTHING`, [event.id,projectFanoutEventNames,securitySystemWebhookEvents],
    );
    if (rowCount) this.db.wakeWork(webhookDeliveryWork);
  }
}
