import {defaultEditorSettings, idSchema, isProjectLifecycleEvent, projectCatalogueOperationSchema, webhookPayloadSchema, type Actor, type StoredWebhookPayload, type WebhookObject} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import type {AccessService} from '../../core';
import {securityAlertVisibility} from '../security-detect';
import type {PublicEventReference} from './payload';

export async function operationalObjects(client: PoolClient, actor: Actor, job: PublicEventReference, access: AccessService): Promise<WebhookObject[]> {
  if (!await access.can(actor,'observability.view',{},client,'read')) return [];
  const kind = job.event_type === 'observability.alert.changed' ? 'observability-alert'
    : job.event_type === 'observability.export.changed' ? 'observability-export' : 'observability-logging';
  let owned: Set<string> | undefined;
  if (kind === 'observability-export') {
    if (!await access.can(actor,'observability.export',{},client,'read')) return [];
    const {rows} = await client.query<{id:string}>(`SELECT id FROM observability_exports WHERE owner_id=$1 AND id=ANY($2::uuid[])`,
      [actor.id,job.targets.flatMap(target=>idSchema.safeParse(target.observabilityId).success?[target.observabilityId]:[])]);
    owned = new Set(rows.map(row=>row.id));
  }
  const objects = job.targets.flatMap(({observabilityId:id,check,severity,state,component,level}) => {
    if (kind === 'observability-export' && (!id || !owned?.has(id))) return [];
    const object = kind === 'observability-alert' ? {kind,id,check,severity,state}
      : kind === 'observability-export' ? {kind,id,state} : {kind,component,level};
    return [object];
  });
  const parsed = webhookPayloadSchema.shape.objects.safeParse(objects);
  return parsed.success ? parsed.data : [];
}

export async function securityObjects(client:PoolClient,actor:Actor,job:PublicEventReference,access:AccessService):Promise<WebhookObject[]> {
  let objects:unknown[];
  if (job.event_type==='audit.entry.recorded') {
    if (!(await client.query('SELECT 1 FROM audit_settings WHERE singleton AND stream_enabled')).rowCount) return [];
    objects = job.targets.map(({auditId:id,area,action,outcome})=>({kind:'audit-entry',id,area,action,outcome}));
  } else if (job.event_type==='audit.settings.changed') {
    objects = job.targets.map(({version})=>({kind:'audit-settings',version}));
  } else if (job.event_type==='security-detect.rule.changed') {
    objects = job.targets.map(({ruleId:id,operation})=>({kind:'dlp-rule',id,operation}));
  } else if (job.event_type==='security-detect.retroscan.changed') {
    objects = job.targets.map(({retroscanId:id,state})=>({kind:'dlp-retroscan',id,state}));
  } else if (job.event_type==='security-detect.alert.changed') {
    const args:unknown[]=[job.targets.flatMap(({alertId})=>idSchema.safeParse(alertId).success?[alertId]:[])];
    const allowed=securityAlertVisibility(access,actor,value=>'$'+args.push(value));
    const {rows}=await client.query<{id:string}>(`SELECT a.id FROM security_detect_alerts a WHERE a.id=ANY($1::uuid[]) AND (${allowed})`,args);
    const visible=new Set(rows.map(row=>row.id));
    objects = job.targets.flatMap(({alertId:id,detection,severity,alertStatus:status})=>
      id && visible.has(id)?[{kind:'security-alert',id,detection,severity,status}]:[]);
  } else return [];
  const parsed = webhookPayloadSchema.shape.objects.safeParse(objects);
  return parsed.success ? parsed.data : [];
}

export async function visibleSecurityAlerts(db: Pick<PoolClient, 'query'>, access: AccessService,
  readers: readonly Actor[], event: StoredWebhookPayload) {
    const ids = event.objects.flatMap(object=>object.kind==='security-alert'?[object.id]:[]);
    const args:unknown[]=[ids];
    const readable=readers.map(actor=>`(${securityAlertVisibility(access,actor,value=>'$'+args.push(value))})`).join(' AND ');
    const {rows}=await db.query<{id:string}>(`SELECT a.id FROM security_detect_alerts a WHERE a.id=ANY($1::uuid[]) AND ${readable}`,args);
    const visible=new Set(rows.map(row=>row.id));
    return event.objects.filter(object=>object.kind==='security-alert' && visible.has(object.id));
}

type EditorSettingsObject = Extract<WebhookObject, {kind: 'editorSettings'}>;
export async function editorSettingsObject(client: PoolClient, projectId: string): Promise<EditorSettingsObject> {
  const {rows: [row]} = await client.query<EditorSettingsObject['renderers']>(
    'SELECT description_renderer AS description,comment_renderer AS comment FROM editor_settings WHERE project_id=$1', [projectId],
  );
  return {kind: 'editorSettings', id: projectId, projectId, renderers: row ?? {...defaultEditorSettings.renderers}};
}


export function projectCatalogueObjects(job: PublicEventReference): WebhookObject[] | undefined {
  if (job.event_type === 'projects.category.changed') {
    return job.targets.flatMap(({categoryId,operation}) => {
      const valid = projectCatalogueOperationSchema.safeParse(operation);
      return categoryId && valid.success ? [{kind:'project-category',id:categoryId,operation:valid.data}] : [];
    });
  }
  if (job.event_type==='projects.template.changed')
    return job.targets.flatMap(({templateId,operation})=>templateId && (operation==='created'||operation==='updated'||operation==='deleted')
      ? [{kind:'project-template',id:templateId,operation}] : []);
  if (isProjectLifecycleEvent(job.event_type))
    return job.project_id ? [{kind:'project-lifecycle',id:job.project_id}] : [];
}
