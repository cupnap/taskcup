import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {localeSchema} from '../localization/schemas';
import {z} from 'zod';
import {dateTimeCheck, urlCheck} from '../../validation';
import {idSchema, nameSchema, pageSchema} from '../../common';
import {aiJobErrorSchema} from '../ai/job-errors';

const plain = /^[^\0\p{Cs}]*$/u;
const text = (max: number) => z.string().trim().min(1).max(max).regex(plain);
const version = taskcupNumber().int().positive().max(2147483647);
export const agentExecutionSchema=z.enum(['external','builtIn']);
export const agentInstructionLimit = 12000;
export const agentSecretLimits = {count: 20, length: 500};
export const agentSecretNameSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/);
const agentSecretValue = z.string().min(3).max(agentSecretLimits.length).regex(plain);
const agentSecretInput = z.object({name: agentSecretNameSchema, value: agentSecretValue.optional()}).strict();
const namedAgentSecrets = z.array(agentSecretInput).max(agentSecretLimits.count)
  .refine(items => new Set(items.map(item => item.name)).size === items.length, 'Secret names must be unique');
// Clients of the previous profile API can still submit a list of values. The response always uses names.
const legacyAgentSecrets = z.array(text(agentSecretLimits.length).min(3)).max(agentSecretLimits.count)
  .refine(items => new Set(items.map(item => item.normalize('NFKC').toLowerCase())).size === items.length);
export const agentSecretsSchema = taskcupUnion([namedAgentSecrets, legacyAgentSecrets]);
export const agentSecretMetadataSchema = z.object({name: agentSecretNameSchema, configured: z.literal(true)});
export const agentActionFieldLimits = {count: 20, items: 50};
// A JSONPath subset: $.key, $.list[0] and at most one $.list[*] per field.
export const agentActionFieldSchema = z.object({
  name: z.string().regex(/^[a-z][a-zA-Z0-9_]{0,62}$/),
  path: z.string().max(256).regex(/^\$(?:\.[A-Za-z_][A-Za-z0-9_-]{0,62}|\[(?:\d{1,4}|\*)\])+$/)
    .refine(path => path.split('[*]').length <= 2, 'Use at most one [*] in a field path'),
}).strict();
const actionFields = z.array(agentActionFieldSchema).max(agentActionFieldLimits.count)
  .refine(items => new Set(items.map(item => item.name)).size === items.length, 'Field names must be unique');
export const agentContextActionSchema = z.object({
  url: text(2048).check(urlCheck),
  bearerSecret: agentSecretNameSchema,
  // Only these response values reach the model; the response body itself never does.
  fields: actionFields.default([]),
}).strict();

export const agentProfileInputSchema = z.object({
  name: nameSchema.regex(plain),
  description: z.string().trim().max(1000).regex(plain),
  instructions: text(agentInstructionLimit),
  secrets: agentSecretsSchema.optional(),
  contextAction: agentContextActionSchema.nullable().optional(),
  enabled: z.boolean(),
  execution: agentExecutionSchema.optional(),
}).strict();
export const agentProfileUpdateSchema = agentProfileInputSchema.extend({version});
export const agentProfileDeleteSchema = z.object({version}).strict();
export const agentProfileSchema = agentProfileInputSchema.omit({secrets: true, contextAction: true}).extend({
  id: idSchema, projectId: idSchema, accountId: idSchema, version, execution:agentExecutionSchema,
});
export const agentStudioSchema = agentProfileSchema.extend({
  secrets: z.array(agentSecretMetadataSchema),
  contextAction: agentContextActionSchema.nullable(),
});
export const agentSessionInputSchema = z.object({issueId: idSchema, prompt: text(12000),language:localeSchema.optional()}).strict();
export const agentSessionStateSchema = z.enum(['queued', 'running', 'waiting', 'succeeded', 'failed', 'cancelled']);
export const agentSessionPageSchema = pageSchema.extend({state: agentSessionStateSchema.optional(),issueId:idSchema.optional()});
export const agentSessionSummarySchema = z.object({
  id: idSchema, projectId: idSchema, issueId: idSchema, issueKey: z.string(), issueTitle: z.string(),
  agentId: idSchema, agentName: nameSchema, state: agentSessionStateSchema, version,
  updatedAt: z.string().check(dateTimeCheck), error:aiJobErrorSchema.optional(),
});
export const agentMessageSchema = z.object({
  role: z.enum(['user', 'agent']), text: text(12000), createdAt: z.string().check(dateTimeCheck),
});
export const agentSessionSchema = agentSessionSummarySchema.extend({
  messages: z.array(agentMessageSchema).max(32),
  instructions: agentProfileInputSchema.shape.instructions.optional(),
});

const operation = <T extends string>(value: T) => z.object({operation: z.literal(value), version}).strict();
export const agentSessionUpdateSchema = z.discriminatedUnion('operation', [
  operation('claim'), operation('cancel'),
  operation('ask').extend({text: text(12000)}),
  operation('reply').extend({text: text(12000)}),
  operation('complete').extend({text: text(12000)}),
  operation('fail').extend({text: text(12000)}),
]);

export type AgentContextAction = z.infer<typeof agentContextActionSchema>;
export type AgentActionField = z.infer<typeof agentActionFieldSchema>;
export type AgentContextActionInput = z.input<typeof agentContextActionSchema>;
export type AgentProfile = z.infer<typeof agentProfileSchema>;
export type AgentProfileInput = z.infer<typeof agentProfileInputSchema>;
export type AgentProfileUpdate = z.infer<typeof agentProfileUpdateSchema>;
export type AgentStudio = z.infer<typeof agentStudioSchema>;
export type AgentSessionInput = z.infer<typeof agentSessionInputSchema>;
export type AgentSessionState = z.infer<typeof agentSessionStateSchema>;
export type AgentSessionSummary = z.infer<typeof agentSessionSummarySchema>;
export type AgentSessionPage = z.infer<typeof agentSessionPageSchema>;
export type AgentMessage = z.infer<typeof agentMessageSchema>;
export type AgentSession = z.infer<typeof agentSessionSchema>;
export type AgentSessionUpdate = z.infer<typeof agentSessionUpdateSchema>;
