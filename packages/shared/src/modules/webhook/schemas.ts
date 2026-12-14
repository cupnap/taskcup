import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';
import {taskcupRecord} from '../../validation-record';
import {dateTimeCheck, offsetDateTimeCheck} from '../../validation';
import {commentReactionSchema} from '../comment/schemas';
import { idSchema, nameSchema, pageSchema } from '../../common';
import {classificationSchema,isSystemPolicyEvent} from '../policies/schemas';
import { epicColorSchema, epicNameSchema, epicStatusSchema, environmentSchema, startDateSchema } from '../issue-extras/schemas';
import { releaseOperationSchema } from '../releases/schemas';
import { savedReportOperationSchema } from '../report/saved';
import { issueConfigKindSchema } from '../issue-config/schemas';
import { screenKindSchema } from '../screens/schemas';
import { componentOperationSchema } from '../components/schemas';
import { isObservabilityEvent, observabilityAlertEventStateSchema, observabilityAlertSeveritySchema, observabilityCheckNameSchema, observabilityExportStateSchema,
  observabilityLogLevelSchema } from '../observability/schemas';
import { identityAccountOperationSchema } from '../identity/schemas';
import { isTeamSiteEvent, teamOperationSchema } from '../teams/schemas';
import { queryFilterOperationSchema } from '../query/saved';
import { projectCatalogueOperationSchema } from '../projects/catalogue-schemas';
import { filterSubscriptionOperationSchema } from '../query/subscriptions';
import { publicEventNames } from '../../generated/catalog';
import { documentVersion } from '../document/model';
import { editorRendererSchema } from '../editor/schemas';
import {auditAreaSchema,auditOutcomeSchema} from '../audit/schemas';
import {publicEvents as auditEvents} from '../audit/catalog';
import {dlpRetroscanChangedSchema,dlpRuleChangedSchema,publicEvents as detectionEvents} from '../security-detect/catalog';
import {detectionKindSchema,detectionSeveritySchema,detectionStatusSchema} from '../security-detect/schemas';
import {mailTemplateKindSchema, mailTemplateLanguageSchema, mailTemplateQuerySchema} from '../mail/templates';
import {events as notificationEvents} from '../notification/catalog';
import {workflowEventNameSchema} from '../workflow/event-name';
import { devopsExecutionStatusSchema, devopsKindSchema } from '../devops/schemas';
import { planOperationSchema } from '../plans/catalog';
import { siteBackupFormatSchema, siteBackupStateSchema } from '../site-export/backup-values';

export const webhookEventSchema = z.enum(publicEventNames);
export const securitySystemWebhookEvents = [...auditEvents,...detectionEvents] as const;
export function securitySystemWebhookAction(event:string) {
  if (auditEvents.some(type=>type===event)) return 'audit.view' as const;
  if (detectionEvents.some(type=>type===event)) return 'security-detect.view' as const;
  return undefined;
}
export function isProjectLifecycleEvent(event:string) {
  return event==='project.trashed' || event==='project.recovered' || event==='project.purged';
}
// Site-wide events need a system webhook and a delivery actor holding this action.
export function systemWebhookAction(event:string) {
  if(event==='projects.template.changed') return 'projects.templates.manage' as const;
  if(isProjectLifecycleEvent(event)) return 'projects.trash.view' as const;
  if(event==='projects.category.changed') return 'projects.categories.manage' as const;
  const security = securitySystemWebhookAction(event);
  if (security) return security;
  if(event.startsWith('goals.home.')) return 'goals.home' as const;
  if(event==='mcp.settings.changed') return 'mcp.manage' as const;
  if(event==='chat.installation.changed') return 'chat.admin' as const;
  if(event==='admin-settings.changed') return 'admin-settings.manage' as const;
  if(event==='mail.template.changed') return 'mail.admin' as const;
  if(event==='notification.event.changed') return 'notification.admin' as const;
  if(event==='dashboard.system.changed') return 'dashboard.system.manage' as const;
  if(event==='automation.usage.threshold' || event==='automation.retention.changed') return 'automation.admin' as const;
  if(event==='api-limits.changed') return 'api-limits.inspect' as const;
  if(event==='screens.catalogue.changed') return 'screens.manage' as const;
  if(event==='issue-config.catalogue.changed') return 'issue-config.manage' as const;
  if(event==='ai.settings.changed') return 'ai.manage' as const;
  if(event==='export.settings.changed') return 'export.manage' as const;
  if(event.startsWith('directory-sync.')) return 'directory-sync.manage' as const;
  if(event.startsWith('site-export.') && event!=='site-export.project.imported') return 'site-export.view' as const;
  if(isObservabilityEvent(event)) return 'observability.view' as const;
  if(isTeamSiteEvent(event)) return 'teams.admin' as const;
  if(event==='plans.changed') return 'plans.view' as const;
  if(isSystemPolicyEvent(event)) return 'policies.manage' as const;
  if(event.startsWith('sso.')) return 'sso.manage' as const;
  if(event.startsWith('oauth.')) return 'oauth.manage' as const;
  if(event.startsWith('push.')) return 'push.admin' as const;
  return undefined;
}
// Site events reach only system webhooks; project webhooks receive project events alone.
export type WebhookEventScope = 'site' | 'project';
export function webhookEventScope(event: string): WebhookEventScope {
  return systemWebhookAction(event) || systemDirectoryWebhookAction(event) ? 'site' : 'project';
}
export const webhookStateSchema = z.enum(['active', 'disabled', 'paused']);
export const webhookPauseReasonSchema = z.enum(['owner_access', 'actor_access', 'endpoint_gone', 'continuous_failures']);
const timestamp = z.string().check(dateTimeCheck);
const tql = z.string().max(8192).regex(/^[^\0]*$/).trim();
const events = z.array(webhookEventSchema).min(1).max(publicEventNames.length)
  .refine(items => new Set(items).size === items.length, 'Duplicate events');
const actorId = idSchema.nullable();
const url = z.string().min(1).max(8192);
export const webhookTransportSchema = z.enum(['webhook','slack','teams']);
export type WebhookTransport = z.infer<typeof webhookTransportSchema>;
const webhookVersion = z.string().regex(/^[1-9]\d{0,18}$/);
export const webhookCreateSchema = z.object({
  name: nameSchema, url, events, tql: tql.default(''), enabled: z.boolean().default(true), actorId: actorId.optional(),
  transport:webhookTransportSchema.optional(),excludeBody:z.boolean().optional(),
}).strict();
export const webhookPatchSchema = z.object({
  name: nameSchema, url, events, tql, enabled: z.boolean(), actorId,version:webhookVersion,excludeBody:z.boolean(),
}).partial().strict().refine(input => Object.keys(input).some(key=>key!=='version'), 'No webhook changes');
export const webhookListSchema = pageSchema;
export const webhookSubscriptionSchema = z.object({
  oauthManaged:z.boolean().optional(), oauthExpiresAt:timestamp.nullable().optional(), pluginKey:z.string().nullable().optional(),
  oauthAutoRenew:z.boolean().optional(), oauthDeliveryGapSince:timestamp.nullable().optional(),
  oauthReconnectRequired:z.boolean().optional(), oauthDetached:z.boolean().optional(),
  transport:webhookTransportSchema.optional(),version:webhookVersion.optional(),
  id: idSchema, projectId: idSchema.nullable(), ownerId: idSchema, actorId: idSchema,
  name: nameSchema, url, events, tql, enabled: z.boolean(), state: webhookStateSchema,
  pauseReason: webhookPauseReasonSchema.nullable(), secretConfigured: z.boolean(),excludeBody:z.boolean(),
  previousSecretUntil: timestamp.nullable(), createdAt: timestamp, updatedAt: timestamp,
  failureSince: timestamp.nullable(), lastSuccessAt: timestamp.nullable(), lastFailureAt: timestamp.nullable(),
}).strict();
export const webhookIssuedSchema = z.object({item: webhookSubscriptionSchema, secret: z.string().regex(/^whsec_[A-Za-z0-9_-]{43}$/).nullable()}).strict();
export const webhookRotateSchema = z.object({overlapSeconds: taskcupNumber().int().min(60).max(86400).default(3600)}).strict();

const markdown = z.string().describe('Markdown. Mentions appear as @[user id], embedded files link to the issue attachment API.');
const document = z.object({
  type: z.literal('doc'), version: z.literal(documentVersion),
  content: z.array(z.object({type: z.string()}).passthrough()),
}).strict().describe('Rich text document, schema version 1. Nodes and marks follow Atlassian Document Format semantics: '
  + 'paragraph, heading, lists, taskList, table, panel, expand, codeBlock, mediaSingle, mention, emoji, date, status.');
const issueFields = z.object({
  title: z.string(), description: markdown, descriptionDocument: document, typeId: idSchema, statusId: idSchema,
  priorityId: idSchema, resolutionId: idSchema.nullable().optional(), labels: z.array(z.string()), dueDate: z.string().nullable(),
  resolvedAt: timestamp.nullable(), assigneeId: idSchema.nullable(), authorId: idSchema,
  creatorId: idSchema.optional(), startDate: startDateSchema.optional(), environment: environmentSchema.optional(),
  epicName: epicNameSchema.optional(), epicColor: epicColorSchema.optional(), epicStatus: epicStatusSchema.optional(),
  flagged: z.boolean().optional(), targetStart: startDateSchema.optional(), targetEnd: startDateSchema.optional(),
  fixVersions: z.array(idSchema).optional(), affectedVersions: z.array(idSchema).optional(),
  originalEstimate: taskcupNumber().int().nonnegative().nullable().optional(),
  remainingEstimate: taskcupNumber().int().nonnegative().nullable().optional(),
  componentIds: z.array(idSchema).optional(),
  categoryId: idSchema.nullable().optional(),
  goalIds: z.array(idSchema).optional(),
  teamId: idSchema.optional(),
}).strict();
const scalar = taskcupUnion([z.string(), taskcupNumber(), z.boolean(), z.null()]);
const fieldValue = taskcupUnion([scalar, z.array(scalar), document]);
const customValues = taskcupRecord(idSchema, fieldValue);
const externalLinkChange = z.object({
  id: idSchema, operation: z.enum(['created', 'updated', 'deleted']), version: taskcupNumber().int().positive(),
}).strict();
const issue = z.object({
  kind: z.literal('issue'), id: idSchema, key: z.string(), projectId: idSchema,
  approvals: z.array(z.object({id: idSchema, state: z.enum(['pending','approved','declined','cancelled'])}).strict()).optional(),
  fields: issueFields.optional(), customFields: customValues.optional(),
  changes: z.array(z.object({field:z.string(), before:fieldValue, after:fieldValue}).strict()).optional(),
  workflowEvents: workflowEventNameSchema.array().min(1).optional(),
  worklog: z.object({id: idSchema, seconds: taskcupNumber().int().positive().optional(), startedAt: timestamp.optional()}).strict().optional(),
  comment: z.object({id:idSchema, body:markdown.optional(), bodyDocument:document.optional(), pinned:z.boolean().optional(),
    reaction:commentReactionSchema.optional(), reacted:z.boolean().optional()}).strict().optional(),
  attachments: z.array(z.object({id: idSchema}).strict()).optional(),
  remoteLinks: z.array(z.object({id: idSchema, operation: z.enum(['created', 'updated', 'deleted'])})).optional(),
  notificationEventIds: z.array(idSchema).optional(),
  development: z.array(z.object({
    id:idSchema,kind:devopsKindSchema,deleted:z.boolean(),status:devopsExecutionStatusSchema.optional(),
  }).strict()).optional(),
  externalLinks: z.array(externalLinkChange).optional(),
}).strict();
const sprint = z.object({
  kind:z.literal('sprint'), id:idSchema, projectId:idSchema, boardId:idSchema, name:z.string(), goal:z.string(),
  status:z.enum(['planned', 'active', 'completed']), startDate:z.string().nullable(), endDate:z.string().nullable(),
}).strict();
const board = z.object({kind: z.literal('board'), id: idSchema, projectId: idSchema}).strict();
const sprintDeletion = z.object({
  kind: z.literal('sprint-deletion'), id: idSchema, projectId: idSchema, boardId: idSchema,
}).strict();
const project = z.object({
  kind:z.literal('project'), id:idSchema, key:z.string(), name:z.string(), archived:z.boolean(),
}).strict();
const configuration = z.object({
  kind: z.literal('issue-configuration'), id: idSchema, configuration: issueConfigKindSchema,
  operation: z.enum(['created', 'updated', 'deleted']),
}).strict();
const configurationAssignment = z.object({
  kind: z.literal('issue-configuration-assignment'), id: idSchema,
  typeSchemeId: idSchema, prioritySchemeId: idSchema,
}).strict();
const screenConfiguration = z.object({
  kind: z.literal('screen-configuration'), id: idSchema, configuration: screenKindSchema,
  operation: z.enum(['created', 'updated', 'deleted']),
}).strict();
const screenProjectConfiguration = z.object({
  kind: z.literal('screen-project-configuration'), id: idSchema, projectId: idSchema,
  operation: z.enum(['assignment', 'layout']), typeId: idSchema.optional(),
}).strict();
const release = z.object({
  kind: z.literal('release'), id: idSchema.nullable(), projectId: idSchema,
  operation: releaseOperationSchema.or(z.literal('assignments')),
}).strict();
const savedReport = z.object({
  kind: z.literal('saved-report'), id:idSchema, projectId:idSchema, operation:savedReportOperationSchema,
}).strict();
const customFieldDefinition = z.object({
  kind:z.literal('custom-field-definition'), id:idSchema, projectId:idSchema.optional(),
  operation:z.enum(['created','updated','deleted','backfilled']),
}).strict();
const customFieldContext = z.object({
  kind:z.literal('custom-field-context'), id:idSchema, fieldId:idSchema, projectId:idSchema.optional(),
  operation:z.enum(['created','updated','deleted']),
}).strict();
const customFieldConfiguration = z.object({
  kind:z.literal('custom-field-configuration'), id:idSchema, configurationId:idSchema.optional(),
  schemeId:idSchema.optional(), projectId:idSchema.optional(),
  operation:z.enum(['created','updated','deleted','assigned']),
}).strict();
const component = z.object({
  kind: z.literal('component'), id: idSchema, projectId: idSchema,
  operation: componentOperationSchema, targetId: idSchema.optional(),
}).strict();
export const webhookSchemeOperationSchema = z.enum(['created', 'updated', 'deleted', 'published', 'attached', 'detached']);
const scheme = z.object({
  kind: z.literal('configuration-scheme'), id: idSchema, projectId: idSchema.optional(),
  configuration: z.enum(['workflow', 'issue-security']), operation: webhookSchemeOperationSchema,
}).strict();
const workflowPublication = z.object({
  kind: z.literal('workflow-publication'), id: idSchema, projectId: idSchema, version: taskcupNumber().int().positive(),
}).strict();
const ssoConfiguration = z.object({
  kind:z.literal('sso-configuration'),configuration:z.enum(['policy','domain','provider']),id:idSchema.optional(),
}).strict();
const ssoAccount = z.object({kind:z.literal('sso-account'),id:idSchema,providerId:idSchema.optional()}).strict();
const directoryAccount = z.object({kind: z.literal('directory-account'), id: idSchema, operation: identityAccountOperationSchema}).strict();
const directoryChange = z.object({
  kind: z.literal('directory'), id: idSchema.optional(),
  resource: z.enum(['role', 'group', 'global-grant', 'product-access', 'group-administrators']),
  operation: z.enum(['created', 'updated', 'deleted']),
}).strict();
const directoryPolicy = z.object({kind: z.literal('directory-policy')}).strict();
const savedFilter = z.object({kind: z.literal('saved-filter'), id: idSchema, operation: queryFilterOperationSchema}).strict();
const filterSubscription = z.object({
  kind: z.literal('filter-subscription'), id: idSchema, filterId: idSchema, operation: filterSubscriptionOperationSchema,
}).strict();
const invitations = z.object({kind: z.literal('invitations'), count: taskcupNumber().int().positive()}).strict();
const projectAccess = z.object({
  kind: z.literal('access-request'), id: idSchema, projectId: idSchema, issueId: idSchema.optional(),
  operation: z.enum(['approved', 'declined']),
}).strict();
const pluginRequestChange = z.object({
  kind:z.literal('plugin-request'),id:idSchema,operation:z.enum(['requested','approved','declined']),
}).strict();
const pluginDeployment = z.object({
  kind:z.literal('plugin-deployment'),id:idSchema,
  environment:z.enum(['production','staging','development']),
  operation:z.enum(['installed','updated','disabled','enabled','uninstalled']),
}).strict();

export function systemDirectoryWebhookAction(event: string) {
  switch (event) {
    case 'identity.account.changed':
    case 'identity.directory-policy.changed':
      return 'admin.users.manage' as const;
    case 'permission-directory.changed':
      return 'permission-directory.admin' as const;
    case 'query.filters.changed':
    case 'query.filter-subscriptions.changed':
      return 'query.filters.admin' as const;
    case 'access-requests.invited':
      return 'permission-directory.users.admin' as const;
    case 'plugins.request.changed':
      return 'plugins.request.review' as const;
    case 'plugins.deployment.changed':
      return 'plugins.manage' as const;
  }
}
const editorSettings = z.object({
  kind:z.literal('editorSettings'), id:idSchema.describe('The project the settings belong to'), projectId:idSchema,
  renderers:z.object({description:editorRendererSchema, comment:editorRendererSchema}).strict(),
}).strict();
const checklistTemplate = z.object({
  kind:z.literal('checklistTemplate'), id:idSchema, projectId:idSchema, deleted:z.boolean(),
  name:z.string().optional(), items:z.array(z.string()).optional(), createdAt:timestamp.optional(), updatedAt:timestamp.optional(),
}).strict().describe('A deleted template carries only its id, project and deleted: true.');
const team = z.object({kind:z.literal('team'),id:idSchema,operation:teamOperationSchema}).strict();
const hierarchy = z.object({kind:z.literal('issue-hierarchy'),version:taskcupNumber().int().positive()}).strict();
const otherWebhookObjects = [
    externalLinkChange.extend({kind: z.literal('external-page'), projectId: idSchema}),
    z.object({kind:z.literal('mcp-settings'),version:taskcupNumber().int().positive()}).strict(),
    z.object({kind:z.literal('push-policy'),version:taskcupNumber().int().positive()}).strict(),
    z.object({kind:z.literal('access-policy'),version:taskcupNumber().int().positive()}).strict(),
    z.object({kind:z.literal('site-settings'),version:taskcupNumber().int().positive()}).strict(),
    z.object({kind:z.literal('mail-template'),templateKind:mailTemplateKindSchema,language:mailTemplateLanguageSchema,
      event:mailTemplateQuerySchema.shape.event,projectId:idSchema.optional(),version:taskcupNumber().int().positive(),configured:z.boolean()}).strict(),
    z.object({kind:z.literal('notification-scheme'),id:idSchema,projectId:idSchema.optional(),
      operation:notificationEvents['notification.scheme.changed'].shape.operation}).strict(),
    z.object({kind:z.literal('notification-event'),id:idSchema,
      operation:notificationEvents['notification.event.changed'].shape.operation}).strict(),
    z.object({kind:z.literal('site-backup'),id:idSchema,format:siteBackupFormatSchema,state:siteBackupStateSchema}).strict(),
    z.object({kind:z.literal('site-backup-schedule'),enabled:z.boolean(),format:siteBackupFormatSchema}).strict(),
    z.object({kind:z.literal('site-maintenance'),enabled:z.boolean()}).strict(),
    z.object({kind:z.literal('site-restoration'),sandbox:z.boolean()}).strict(),
    z.object({kind:z.literal('project-transfer'),id:idSchema,projectId:idSchema,
      mode:z.enum(['project','configuration']),version:taskcupNumber().int().positive()}).strict(),
    z.object({kind:z.literal('system-dashboard'),id:idSchema}).strict(),
    z.object({kind:z.literal('api-limits'),version:taskcupNumber().int().positive()}).strict(),
    z.object({kind:z.literal('guest-assignment'),id:idSchema}).strict(),
    z.object({kind:z.literal('project-lifecycle'),id:idSchema}).strict(),
    z.object({kind:z.literal('project-template'),id:idSchema,operation:z.enum(['created','updated','deleted'])}).strict(),
    z.object({kind:z.literal('project-migration'),id:idSchema,projectId:idSchema,targetProjectId:idSchema,count:taskcupNumber().int().nonnegative()}).strict(),
    z.object({kind:z.literal('project-classification'),id:idSchema,classification:classificationSchema.nullable()}).strict(),
    z.object({kind:z.literal('project-category'),id:idSchema,operation:projectCatalogueOperationSchema}).strict(),
    z.object({kind:z.literal('project-shortcut'),id:idSchema,projectId:idSchema,operation:projectCatalogueOperationSchema}).strict(),
    z.object({kind:z.literal('chat-installation'),id:idSchema,operation:z.enum(['create','connect','disconnect','delete'])}).strict(),
    z.object({kind:z.literal('chat-subscription'),id:idSchema,projectId:idSchema,operation:z.enum(['create','update','delete'])}).strict(),
    z.object({kind:z.literal('form-template'),id:idSchema,projectId:idSchema,operation:z.enum(['created','updated','deleted'])}).strict(),
    z.object({kind:z.literal('issue-form'),id:idSchema,projectId:idSchema,issueId:idSchema,templateId:idSchema,
      status:z.enum(['open','submitted','locked'])}).strict(),
    z.object({kind:z.literal('agent-profile'),id:idSchema,projectId:idSchema,operation:z.enum(['create','update','delete'])}).strict(),
    z.object({kind:z.literal('automation-rule'),id:idSchema,operation:z.enum(['create','update','delete'])}).strict(),
    z.object({kind:z.literal('automation-run'),id:idSchema,ruleId:idSchema,status:z.enum(['success','failed','skipped','limited'])}).strict(),
    z.object({kind:z.literal('automation-limits'),monthlyLimit:taskcupNumber().int().nonnegative().nullable(),version:taskcupNumber().int().positive(),
      projectId:idSchema.optional(),inherit:z.boolean().optional()}).strict(),
    z.object({kind:z.literal('automation-usage'),month:z.string().date(),threshold:taskcupUnion([z.literal(80),z.literal(100)])}).strict(),
    z.object({kind:z.literal('oauth-policy')}).strict(),
    z.object({kind:z.literal('oauth-client'),id:idSchema,userId:idSchema.optional()}).strict(),
    z.object({kind:z.literal('issue-description-template'),id:idSchema,projectId:idSchema}).strict(),
    z.object({kind:z.literal('issue-archive-job'),id:idSchema,projectId:idSchema}).strict(),
    z.object({kind:z.literal('import-job'),id:idSchema,projectId:idSchema.optional(),
      status:z.enum(['completed','cancelled','failed'])}).strict(),
    sprint, sprintDeletion, board, project, configuration, configurationAssignment, release, savedReport, component, scheme, workflowPublication, ssoConfiguration, ssoAccount,
    z.object({kind: z.literal('goal'), id: idSchema, projectId: idSchema, operation: z.enum(['created','updated'])}).strict(),
    z.object({kind: z.literal('status-update'), id: idSchema, projectId: idSchema, goalId: idSchema.optional()}).strict(),
    z.object({kind: z.literal('home-project'), id: idSchema, operation: z.enum(['created','updated'])}).strict(),
    z.object({kind: z.literal('home-project-update'), id: idSchema, homeProjectId: idSchema}).strict(),
    z.object({kind: z.literal('issue-category'), id: idSchema, projectId: idSchema, operation: z.enum(['created','updated','retired'])}).strict(),
    customFieldDefinition, customFieldContext, customFieldConfiguration, screenConfiguration, screenProjectConfiguration, team, hierarchy,
    z.object({kind:z.literal('plan'),id:idSchema,operation:planOperationSchema}).strict(),
    editorSettings, checklistTemplate,
    z.object({kind:z.literal('observability-alert'),id:idSchema,check:observabilityCheckNameSchema,
      severity:observabilityAlertSeveritySchema,state:observabilityAlertEventStateSchema}).strict(),
    observabilityLogLevelSchema.extend({kind:z.literal('observability-logging')}),
    z.object({kind:z.literal('observability-export'),id:idSchema,state:observabilityExportStateSchema}).strict(),
    z.object({kind:z.literal('audit-entry'),id:idSchema,area:auditAreaSchema,action:z.string(),outcome:auditOutcomeSchema}).strict(),
    z.object({kind:z.literal('audit-settings'),version:taskcupNumber().int().positive()}).strict(),
    z.object({kind:z.literal('security-alert'),id:idSchema,detection:detectionKindSchema,severity:detectionSeveritySchema,
      status:detectionStatusSchema}).strict(),
    dlpRuleChangedSchema.extend({kind:z.literal('dlp-rule')}),
    dlpRetroscanChangedSchema.extend({kind:z.literal('dlp-retroscan')}),
    directoryAccount, directoryChange, directoryPolicy, invitations, projectAccess, savedFilter, filterSubscription, pluginRequestChange, pluginDeployment,
] as const;
export const webhookDeliveryEventSchema = taskcupUnion([webhookEventSchema, z.enum(['webhook.test', 'workflow.transition.webhook'])]);
export const webhookPayloadSchema = z.object({
  version:z.literal(1), event:webhookDeliveryEventSchema,
  id:idSchema, time:timestamp, actor:z.object({id:idSchema}).strict().nullable(),
  objects:z.array(z.discriminatedUnion('kind', [issue, ...otherWebhookObjects])),
}).strict();
// Version 1 deliveries persisted before structured text have only the Markdown projection.
const storedIssue = issue.extend({fields:issueFields.partial({descriptionDocument:true}).optional()});
export const storedWebhookPayloadSchema = webhookPayloadSchema.extend({
  objects:z.array(z.discriminatedUnion('kind', [storedIssue, ...otherWebhookObjects])),
});
export type StoredWebhookPayload = z.infer<typeof storedWebhookPayloadSchema>;

export type WebhookEvent = z.infer<typeof webhookEventSchema>;
export type WebhookPayload = z.infer<typeof webhookPayloadSchema>;
export type WebhookObject = WebhookPayload['objects'][number];
export type WebhookSubscription = z.infer<typeof webhookSubscriptionSchema>;
export type WebhookCreate = z.infer<typeof webhookCreateSchema>;
export type WebhookPatch = z.infer<typeof webhookPatchSchema>;

export const webhookDeliveryStatusSchema = z.enum(['pending', 'running', 'retry', 'delivered', 'failed', 'cancelled', 'skipped']);
const deliveryDate = taskcupPipeline(z.string().check(offsetDateTimeCheck).max(40).refine(value => {
  const year = new Date(value).getUTCFullYear();
  return year >= 1 && year <= 9999;
}).transform(value => {
  const seconds = new Date(value).toISOString().slice(0,19);
  const fraction = /[.](\d+)/.exec(value)?.[1] ?? '';
  return seconds + '.' + fraction.slice(0,6).padEnd(6,'0') + 'Z';
}));
export const webhookDeliveryListSchema = pageSchema.extend({
  from:deliveryDate.optional(), to:deliveryDate.optional(), status:webhookDeliveryStatusSchema.optional(),
}).refine(value => !value.from || !value.to || value.from <= value.to);
export const webhookDeliverySchema = z.object({
  id:idSchema, eventId:idSchema, eventType:webhookDeliveryEventSchema, status:webhookDeliveryStatusSchema,
  eventAt:timestamp, createdAt:timestamp, startedAt:timestamp.nullable(), finishedAt:timestamp.nullable(),
  availableAt:timestamp, attemptCount:taskcupNumber().int().nonnegative(), responseCode:taskcupNumber().int().nullable(),
  errorCode:z.string().nullable(), replayOf:idSchema.nullable(),
}).strict();
export const webhookAttemptSchema = z.object({
  number:taskcupNumber().int().positive(), startedAt:timestamp, finishedAt:timestamp.nullable(), durationMs:taskcupNumber().nonnegative().nullable(),
  requestHeaders:taskcupRecord(z.string(), z.string()), requestBody:z.string().nullable(), responseCode:taskcupNumber().int().nullable(),
  responseBody:z.string().nullable(), errorCode:z.string().nullable(),
}).strict();
export const webhookDeliveryDetailSchema = z.object({
  delivery:webhookDeliverySchema, attempts:z.array(webhookAttemptSchema),
}).strict();
export const webhookDeliveryActionSchema = z.object({}).strict().optional();
export type WebhookDelivery = z.infer<typeof webhookDeliverySchema>;
export type WebhookDeliveryStatus = z.infer<typeof webhookDeliveryStatusSchema>;
export type WebhookDeliveryDetail = z.infer<typeof webhookDeliveryDetailSchema>;
export type WebhookAttempt = z.infer<typeof webhookAttemptSchema>;
