import { taskcupPipeline } from '../../validation-pipeline';
import {z} from 'zod';
import {taskcupRecord} from '../../validation-record';
import {idSchema} from '../../common';
import {pluginTitlesSchema} from './titles';
import {pluginLocalPathSchema} from './local-path';

const key = z.string().min(1).max(80).regex(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/);
const path = pluginLocalPathSchema;
const title = pluginTitlesSchema;
const processModule = z.object({
  key, path, title:title.optional(),
}).strict();
const modules = z.array(processModule).max(20).refine(values=>new Set(values.map(value=>value.key)).size===values.length);
const proposedField=z.enum(['title','priorityId','resolutionId','dueDate','labels']);
const validators=z.array(processModule.extend({
  proposedFields:z.array(proposedField).max(proposedField.options.length)
    .refine(values=>new Set(values).size===values.length).optional(),
})).max(20).refine(values=>new Set(values.map(value=>value.key)).size===values.length);
export const pluginProcessExtensionsSchema = z.object({
  conditions:modules.optional(), validators:validators.optional(), postFunctions:modules.optional(), automationActions:modules.optional(),
}).strict();
export type PluginProcessExtensions = z.infer<typeof pluginProcessExtensionsSchema>;
export type PluginProcessModuleKind = keyof PluginProcessExtensions;
export const pluginConfigSchema = taskcupRecord(
  z.string().min(1).max(64).regex(/^[A-Za-z][A-Za-z0-9_-]*$/),
  z.string().max(512).regex(/^[^\u0000\p{Cs}]*$/u),
).refine(value=>Object.keys(value).length<=16 && !Object.hasOwn(value,'constructor') && !Object.hasOwn(value,'prototype') &&
  new TextEncoder().encode(JSON.stringify(value)).length<=12*1024);
export const pluginProcessRefSchema = z.object({
  pluginKey:key,moduleKey:key,installationId:taskcupPipeline(idSchema.transform(value=>value.toLowerCase())).optional(),config:pluginConfigSchema.optional(),
}).strict();
export type PluginProcessRef = z.infer<typeof pluginProcessRefSchema>;
export const pluginProcessCatalogSchema = z.object({
  pluginKey:key, moduleKey:key, installationId:idSchema,kind:z.enum(['conditions','validators','postFunctions','automationActions']),
  title,
}).strict();
export type PluginProcessCatalogEntry = z.infer<typeof pluginProcessCatalogSchema>;
