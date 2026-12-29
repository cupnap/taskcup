import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';
import {taskcupRecord} from '../../validation-record';
import {urlCheck} from '../../validation';
import { idSchema, nameSchema } from '../../common';
import { projectFunctionScopes, tokenScopeSchema } from '../tokens/schemas';
import { webhookEventSchema } from '../webhook/schemas';

import {pluginLinkSchema,pluginSlotSchema} from './slots';
import {pluginFieldExtensionProperties} from './field-extensions';
import {pluginProcessExtensionsSchema} from './process-extensions';
import {pluginTriggersSchema} from './triggers';
import {pluginUiActionsSchema,pluginUiKitSchema,pluginUiModificationSchema,pluginUiPathSchema} from './ui';
import {pluginEntityDefinitionsSchema} from './entities';
import {pluginInstallUpdateSourceSchema} from './releases';
import {pluginObjectStoreModuleSchema} from './objects';
import {pluginSqlStoreSchema} from './sql-store';
import {pluginEnvironmentSchema} from './environments';
export * from './field-extensions';
export * from './process-extensions';
export * from './triggers';
export * from './ui';
export * from './releases';
export * from './entities';
export * from './objects';
export * from './sql-store';
export * from './storage-settings';
export * from './environments';
export * from './archives';
export * from './workflow-usage';
import {pluginTitlesSchema} from './titles';
import {localeSchema} from '../localization/schemas';
export {pluginModuleTitle, pluginText} from './titles';

export const pluginKeySchema = z.string().min(1).max(80).regex(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/);
export {pluginSlotSchema};
export * from './bridge';
const assetPath = z.string().max(512).regex(/^\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$/);
const unique = (values: readonly string[]) => new Set(values).size === values.length;
// PostgreSQL JSON accepts Unicode scalars, including supplementary characters.
const unicodeText = /^[^\uD800-\uDFFF]*$/u;
const manifestName = nameSchema.regex(unicodeText);
const manifestDescription=z.string().trim().max(2000).regex(/^[^\0]*$/).regex(unicodeText);
const moduleSchema = z.object({
  key:pluginKeySchema, slot:pluginSlotSchema, title:pluginTitlesSchema,
  condition:z.object({issueTypeId:idSchema.optional(),projectId:idSchema.optional()}).strict().optional(),
  link:pluginLinkSchema.optional(),
  url:assetPath.optional(),ui:pluginUiKitSchema.optional(),uiData:pluginUiPathSchema.optional(),uiActions:pluginUiActionsSchema.optional(),
}).strict().superRefine((module,ctx)=>{
  if ((module.slot==='issue.link')!==!!module.link || module.link && !module.url)
    ctx.addIssue({code:'custom',path:['link'],message:'Link previews require a matching origin and path'});
  const declared=Object.keys(module.uiActions??{});
  const actions=(module.ui??[]).flatMap(node=>node.kind==='button' || node.kind==='form'?[node.action]:[]);
  if (!!module.url===!!module.ui || !module.ui && module.uiData ||
    declared.length!==actions.length || actions.some(action=>!Object.hasOwn(module.uiActions??{},action)))
    ctx.addIssue({code:'custom',path:['ui'],message:'Choose a single module surface and declare the paths for all UI actions'});
});
const fields = {
  ...pluginFieldExtensionProperties,
  entities:pluginEntityDefinitionsSchema.optional(),
  uiModifications:z.array(pluginUiModificationSchema).max(32).refine(items=>unique(items.map(item=>item.key))).optional(),
  dataAccess:z.literal('spreadsheet').optional(),
  schemaVersion:z.literal(1), key:pluginKeySchema, name:manifestName, author:manifestName,
  version:z.string().max(64).regex(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/),
  description:manifestDescription, descriptionRu:manifestDescription.optional(),
  descriptions:taskcupRecord(localeSchema,manifestDescription).optional(), icon:assetPath.optional(),
  scopes:z.array(tokenScopeSchema.exclude(['directory:admin', 'monitoring', 'directory:provision', ...projectFunctionScopes])).max(4).refine(unique),
  events:z.array(webhookEventSchema).max(webhookEventSchema.options.length).refine(unique),
  modules:z.array(moduleSchema).max(32).refine(modules => unique(modules.map(m => m.key))),
};
export const pluginManifestSchema = z.discriminatedUnion('kind',[
  z.object({...fields,kind:z.literal('remote'),triggers:pluginTriggersSchema.optional(),
    process:pluginProcessExtensionsSchema.optional(),objectStore:pluginObjectStoreModuleSchema.optional(),
    sqlStore:pluginSqlStoreSchema.optional(),
    baseUrl:z.string().check(urlCheck).max(2048).refine(raw => {
    const url = URL.canParse(raw) ? new URL(raw) : null;
    return !!url && ['https:','http:'].includes(url.protocol) && !url.username && !url.password &&
      !url.search && !url.hash && url.pathname === '/';
  })}).strict(),
  z.object({...fields,kind:z.literal('static'),events:z.array(webhookEventSchema).max(0)}).strict(),
]).superRefine((value,ctx) => {
  if (value.events.length && !value.scopes.length) ctx.addIssue({code:'custom',message:'An event subscription requires API access'});
  if (value.kind==='static' && value.queryFunctions?.length)
    ctx.addIssue({code:'custom',path:['queryFunctions'],message:'Query functions require a remote plugin credential'});
  if (value.kind==='static' && value.modules.some(module=>module.uiData || module.uiActions))
    ctx.addIssue({code:'custom',path:['modules'],message:'Interactive module callbacks require a remote plugin'});
});
export type PluginManifest = z.infer<typeof pluginManifestSchema>;
export type PluginSlot = z.infer<typeof pluginSlotSchema>;
export const pluginPreviewSchema = taskcupUnion([
  z.object({manifest:pluginManifestSchema}).strict(),
  z.object({url:z.string().min(1).max(2048)}).strict(),
]);
export const pluginChecksumSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const pluginArchiveUrlSchema = z.object({
  url:z.string().check(urlCheck).max(2048), sha256:pluginChecksumSchema,
}).strict();
export const pluginRollbackSchema = z.object({
  expectedVersion:z.string().min(1).max(64), consent:z.literal(true),
}).strict();
export const pluginInstallSchema = z.object({
  manifest:pluginManifestSchema, consent:z.literal(true), projectId:idSchema.optional(), projectIds:z.array(idSchema).min(1).refine(ids=>unique(ids.map(id=>id.toLowerCase()))).optional(), archiveId:idSchema.optional(),
  sha256:pluginChecksumSchema.optional(),
  initialUpdateSource:pluginInstallUpdateSourceSchema.optional(),
  environment:pluginEnvironmentSchema.optional(),
  expectedVersion:z.string().max(64).optional(),
}).strict().refine(input=>!(input.projectId && input.projectIds),{path:['projectIds']});
const expectedRelease = z.string().min(1).max(64).optional();
export const pluginToggleSchema = z.object({enabled:z.boolean(),expectedVersion:expectedRelease}).strict();
export const pluginRemoveSchema = z.object({confirm:z.literal(true),expectedVersion:expectedRelease}).strict();

export const pluginStorageKeySchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
export const pluginStorageValueSchema = z.object({value:z.unknown().optional()}).strict()
  .refine(row => row.value !== undefined, 'Expected a JSON value');

export const pluginInstallProofSchema = z.object({
  digest:z.string().regex(/^[a-f0-9]{64}$/),
  proof:z.string().regex(/^\d{1,12}\.[a-f0-9]{64}$/),
}).strict();

export const pluginInstallationSchema = z.object({
  id:idSchema, key:pluginKeySchema, manifest:pluginManifestSchema, enabled:z.boolean(), accountId:idSchema,
  projectId:idSchema.nullable(), projects:z.array(z.object({id:idSchema,key:z.string()}).strict()).nullable(),
  errorCode:z.string().nullable(),
  previousManifest:pluginManifestSchema.nullable().optional(),
  environment:pluginEnvironmentSchema.optional(),
}).strict();
export const pluginOperationSchema = z.object({
  id:idSchema, key:pluginKeySchema, event:z.enum(['installed','updated','disabled','enabled','uninstalled']),
  applicationKey:pluginKeySchema.optional(),environment:pluginEnvironmentSchema.optional(),
  status:z.enum(['pending','done','failed']), createdAt:z.string(), errorCode:z.string().nullable(), attempts:taskcupNumber().int(),
}).strict();
export type PluginOperation = z.infer<typeof pluginOperationSchema>;
export const pluginArchiveUploadSchema = z.object({
  archiveId:idSchema, sha256:pluginChecksumSchema.optional(), manifest:pluginManifestSchema.optional(),
}).strict();

const requestStatus = z.enum(['pending','approved','declined']);
export const pluginRequestInputSchema = z.object({
  name:manifestName, description:z.string().trim().min(1).max(2000).regex(/^[^\0]*$/).regex(unicodeText),
}).strict();
export const pluginRequestDecisionSchema = z.object({
  status:requestStatus.exclude(['pending']), revision:taskcupNumber().int().positive().max(2147483647),
}).strict();
export const pluginRequestSchema = pluginRequestInputSchema.extend({
  id:idSchema, status:requestStatus, revision:taskcupNumber().int(), createdAt:z.string(), decidedAt:z.string().nullable(),
}).strict();
export type PluginRequest = z.infer<typeof pluginRequestSchema>;
export const pluginRequestAdminSchema=pluginRequestSchema.extend({
  requester:z.object({id:idSchema,name:z.string()}).strict(),
});
export type PluginRequestAdminEntry=z.infer<typeof pluginRequestAdminSchema>;
