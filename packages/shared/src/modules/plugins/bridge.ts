import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {urlCheck} from '../../validation';
import {pluginTitlesSchema} from './titles';
import {idSchema,pageSchema} from '../../common';
import {pluginLinkSchema,pluginSlotSchema} from './slots';
import {pluginUiActionKeySchema,pluginUiKitSchema,pluginUiValuesSchema} from './ui';
import {pluginEnvironmentSchema} from './environments';

const contextFields = z.object({
  slot:pluginSlotSchema, projectId:idSchema.optional(), issueId:idSchema.optional(),
}).strict();
function matchesSlot(q:z.infer<typeof contextFields>) {
  if (q.slot.startsWith('issue.')) return !!q.projectId && !!q.issueId;
  if (q.slot.startsWith('project.')) return !!q.projectId && !q.issueId;
  return !q.projectId && !q.issueId;
}
export const pluginContextQuerySchema = contextFields.refine(matchesSlot);
export const pluginFrameQuerySchema = contextFields.extend({version:z.string().min(1).max(64)}).refine(matchesSlot);
export const pluginModuleListSchema = pageSchema.merge(contextFields).extend({includeIssueSlots:z.literal('1').optional()})
  .refine(query=>matchesSlot(query) && (!query.includeIssueSlots || query.slot==='issue.panel'));
export type PluginContextQuery=z.infer<typeof pluginContextQuerySchema>;
const uiContext={version:z.string().min(1).max(64),context:pluginContextQuerySchema};
export const pluginUiInvocationSchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('data'),...uiContext}).strict(),
  z.object({kind:z.literal('action'),...uiContext,action:pluginUiActionKeySchema,values:pluginUiValuesSchema}).strict(),
]);
const id=z.string().min(1).max(80);
const internalPath=z.string().min(2).max(4096).refine(value=>{
  const pathname=value.split(/[?#]/,1)[0]!;
  if (pathname.split('/').some(part=>part==='.' || part==='..')) return false;
  return /^\/[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*\/?$/.test(pathname) && !/[\\\u0000-\u001f]/u.test(value);
});
const uiPath=taskcupUnion([z.literal('/'),internalPath.refine(value=>
  !/^\/(?:api|socket\.io|src|node_modules)(?:[/?#]|$)/i.test(value))]);
export const pluginRemoteInputSchema=z.object({operation:z.string().max(80).regex(/^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*)*$/)}).strict();
export const pluginRemoteTicketSchema=z.object({url:z.string().check(urlCheck),token:z.string()}).strict();
export const pluginRemotePermission=z.enum(['issue.edit','issue.comment','project.members.manage','releases.manage']);
export const pluginRemoteVerifySchema=z.object({
  receipt:z.string().max(2048).regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/),permission:pluginRemotePermission,
}).strict();
export const pluginMessageSchema=z.discriminatedUnion('type',[
  z.object({id,type:z.literal('context')}).strict(),
  z.object({id,type:z.literal('resize'),height:taskcupNumber().int().min(48).max(1600)}).strict(),
  z.object({id,type:z.literal('dialog'),title:z.string().min(1).max(120),text:z.string().min(1).max(4000)}).strict(),
  z.object({id,type:z.literal('flag'),text:z.string().min(1).max(500)}).strict(),
  z.object({id,type:z.literal('navigate'),path:uiPath}).strict(),
  z.object({id,type:z.literal('external'),path:internalPath,label:z.string().trim().min(1).max(120)}).strict(),
  pluginRemoteInputSchema.extend({id,type:z.literal('remote')}).strict(),
  z.object({id,type:z.literal('request'),path:internalPath,method:z.enum(['GET','POST','PUT','PATCH','DELETE']).default('GET'),body:z.unknown().optional()}).strict(),
]);
export const pluginFrameLoadedSchema=z.object({type:z.literal('frameLoaded')}).strict();
export const resolvedPluginModuleSchema=z.object({
  pluginKey:z.string(), bridgeGrant:z.string(), version:z.string(), installationId:idSchema, key:z.string(),
  title:pluginTitlesSchema, url:z.string(), staticRelay:z.literal(true).optional(), contextToken:z.string().optional(),
  externalOrigin:z.string().check(urlCheck).optional(), link:pluginLinkSchema.optional(),
  ui:pluginUiKitSchema.optional(),
  uiHasData:z.literal(true).optional(),
  uiCanInvoke:z.literal(false).optional(),
  slot:pluginSlotSchema.optional(),
  environment:pluginEnvironmentSchema.optional(),
}).strict();
export type ResolvedPluginModule=z.infer<typeof resolvedPluginModuleSchema>;
