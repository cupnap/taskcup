import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {offsetDateTimeCheck, urlCheck} from '../../validation';
import {idSchema,pageResultSchema} from '../../common';

export const incidentProviderSchema=z.enum(['sentry','pagerduty','datadog','new-relic']);
export const incidentStateSchema=z.enum(['open','resolved']);

const name=z.string().trim().min(1).max(120).regex(/^[^\u0000-\u001f\u007f]+$/u);
const version=taskcupNumber().int().min(1).max(2147483647);
const secret=z.string().min(16).max(512).regex(/^[\x21-\x7e]+$/);
const sentrySyncFields={
  baseUrl:z.string().trim().check(urlCheck).max(2048).describe('HTTPS base URL of the Sentry instance'),
  organization:z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/),
};
const sentrySyncInput=z.object({...sentrySyncFields,apiToken:secret}).strict();
export const sentryRuleSchema=z.object({
  projects:z.array(z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/)).max(100),
  levels:z.array(z.enum(['debug','info','warning','error','fatal'])).max(5),
  minOccurrences:taskcupNumber().int().min(1).max(1_000_000_000),
}).strict();
const connectionFields={
  name,actorId:idSchema,typeId:idSchema,resolvedStatusId:idSchema.nullable(),reopenedStatusId:idSchema.nullable(),
};
export const incidentExternalLinkInputSchema=z.object({
  url:z.string().trim().check(urlCheck).max(2048).describe('The URL of an existing Zoom meeting or a Salesforce, Zendesk, HubSpot or ServiceNow record'),
}).strict();
export const sentryBindingInputSchema=z.object({
  connectionId:idSchema,externalId:z.string().regex(/^\d{1,30}$/),
}).strict();
export const sentryBindingDetailsSchema=pageResultSchema(z.object({id:idSchema,name:z.string()}));

export const incidentRelayTemplates={
  datadog:JSON.stringify({
    id:'$ID',alertCycleKey:'$ALERT_CYCLE_KEY',alertTransition:'$ALERT_TRANSITION',
    alertTitle:'$ALERT_TITLE',link:'$LINK',date:'$DATE',
  },null,2),
  'new-relic':[
    '{',
    '  "issueId": {{json issueId}},',
    '  "issueTitle": {{json issueTitle}},',
    '  "state": {{json state}},',
    '  "issueUrl": {{json issuePageUrl}},',
    '  "updatedAt": {{#if closedAt}}{{closedAt}}{{else if acknowledgedAt}}{{acknowledgedAt}}{{else}}{{createdAt}}{{/if}}',
    '}',
  ].join('\n'),
} as const;
export const incidentConnectionInputSchema=z.object(connectionFields).partial({
  resolvedStatusId:true,reopenedStatusId:true,
}).extend({provider:incidentProviderSchema,signingSecret:secret,sentrySync:sentrySyncInput.optional(),
  sentryRule:sentryRuleSchema.nullable().optional()}).strict();
export const incidentConnectionEditSchema=z.object({
  ...connectionFields,signingSecret:secret,enabled:z.boolean(),sentrySync:sentrySyncInput.partial({apiToken:true}).nullable(),
  sentryRule:sentryRuleSchema.nullable(),
}).partial().extend({version}).strict().refine(({version:_version,...changes})=>Object.keys(changes).length>0);
export const incidentConnectionSchema=z.object({
  ...connectionFields,actorId:idSchema.nullable(),typeId:idSchema.nullable(),
  id:idSchema,provider:incidentProviderSchema,version,enabled:z.boolean(),signingConfigured:z.boolean(),
  sentryRule:sentryRuleSchema.nullable(),
  sentrySync:z.object({...sentrySyncFields,credentialConfigured:z.literal(true),reconnectRequired:z.boolean()}).nullable(),
});
export type IncidentProvider=z.infer<typeof incidentProviderSchema>;
export type IncidentState=z.infer<typeof incidentStateSchema>;
export type IncidentConnection=z.infer<typeof incidentConnectionSchema>;
export type IncidentConnectionInput=z.infer<typeof incidentConnectionInputSchema>;
export type IncidentConnectionEdit=z.infer<typeof incidentConnectionEditSchema>;

const zoomIdentifier=z.string().trim().min(1).max(200).regex(/^[A-Za-z0-9_@.+-]+$/).refine(value=>value!=='.'&&value!=='..');
export const zoomAuthorizationMode=z.enum(['account','user']);
const zoomSettingsFields={accountId:zoomIdentifier.nullable(),clientId:zoomIdentifier,host:zoomIdentifier.nullable(),enabled:z.boolean()};
export const zoomSettingsSchema=z.object({
  ...zoomSettingsFields,version,credentialConfigured:z.boolean(),authorizationMode:zoomAuthorizationMode,
});
export const zoomSettingsInputSchema=z.object({
  ...zoomSettingsFields,version:taskcupNumber().int().min(0).max(2147483647),clientSecret:secret.optional(),
  authorizationMode:zoomAuthorizationMode.default('account'),
}).strict().refine(value=>value.authorizationMode==='user'||Boolean(value.accountId&&value.host));
export const zoomMeetingInputSchema=z.object({
  requestId:idSchema,topic:z.string().trim().min(1).max(200).regex(/^[^\u0000-\u001f\u007f]+$/u),
  startsAt:z.string().check(offsetDateTimeCheck),duration:taskcupNumber().int().min(1).max(1440),
}).strict();
export const zoomMeetingStateSchema=z.enum(['queued','scheduled','rescheduling','cancelling','cancelled','failed','uncertain','expired']);
export const zoomRescheduleInputSchema=z.object({version,startsAt:z.string().check(offsetDateTimeCheck)}).strict();
export const zoomMeetingSchema=zoomMeetingInputSchema.omit({requestId:true}).extend({
  id:idSchema,version,state:zoomMeetingStateSchema,joinUrl:z.string().check(urlCheck).nullable(),canCancel:z.boolean(),
  canReschedule:z.boolean(),recordingUrl:z.string().check(urlCheck).nullable(),canLoadRecording:z.boolean(),recordingPending:z.boolean(),
});
export const zoomMeetingDetailsSchema=z.object({
  enabled:z.boolean(),meeting:zoomMeetingSchema.nullable(),canSchedule:z.boolean(),
  meetings:z.array(zoomMeetingSchema),nextCursor:z.string().nullable(),authorization:z.enum(['connected','required','pending']).nullable(),
});
export type ZoomSettings=z.infer<typeof zoomSettingsSchema>;
export type ZoomSettingsInput=z.infer<typeof zoomSettingsInputSchema>;
export type ZoomMeetingInput=z.infer<typeof zoomMeetingInputSchema>;
export type ZoomMeeting=z.infer<typeof zoomMeetingSchema>;
export type ZoomMeetingDetails=z.infer<typeof zoomMeetingDetailsSchema>;
