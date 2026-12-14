import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {offsetDateTimeCheck} from '../../validation';
import {idSchema} from '../../common';

const count = taskcupNumber().int().nonnegative();
export const integrationStateSchema = z.enum(['configured','failing','unconfigured']);
export type IntegrationState = z.infer<typeof integrationStateSchema>;
const card = <K extends string, T extends z.ZodRawShape>(kind: K, fields: T) =>
  z.object({kind:z.literal(kind), state:integrationStateSchema, ...fields}).strict();
export const integrationCardSchema = z.discriminatedUnion('kind',[
  card('tokens',{tokens:count, accounts:count}),
  card('webhooks',{webhooks:count, errors:count}),
  card('mail',{outgoing:z.boolean(), handlers:count, errors:count}),
  card('git',{connections:count, repositories:count, errors:count}),
  card('plugins',{installed:count, enabled:count, errors:count}),
  card('chat',{apps:count, channels:count, errors:count}),
  card('mcp',{groups:count, sessions:count}),
]);
export type IntegrationCard = z.infer<typeof integrationCardSchema>;
export type IntegrationKind = IntegrationCard['kind'];
export const integrationsOverviewSchema = z.object({
  since:z.string().check(offsetDateTimeCheck), cards:z.array(integrationCardSchema),
}).strict();
export type IntegrationsOverview = z.infer<typeof integrationsOverviewSchema>;
export const integrationsOverviewQuerySchema = z.object({}).strict();

export const projectRepositorySchema = z.object({
  id:idSchema, name:z.string(), path:z.string(), url:z.string().nullable(),
  provider:z.enum(['gitlab','bitbucket','github']), connection:z.string(),
}).strict();
export type ProjectRepository = z.infer<typeof projectRepositorySchema>;
export const projectPluginSchema = z.object({
  id:idSchema, key:z.string(), name:z.string(), author:z.string(), version:z.string(),
  scope:z.enum(['site','project']), modules:count,
}).strict();
export type ProjectPlugin = z.infer<typeof projectPluginSchema>;
