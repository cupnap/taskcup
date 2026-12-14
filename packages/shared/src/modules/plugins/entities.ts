import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';
import {taskcupRecord} from '../../validation-record';
import { idSchema, pageSchema } from '../../common';

const name=z.string().min(1).max(40).regex(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/);
const attribute=z.string().min(1).max(40).regex(/^[a-zA-Z][a-zA-Z0-9_]*$/);
const scalar=taskcupUnion([z.string().max(256),taskcupNumber().finite(),z.boolean()]);
const type=z.enum(['string','integer','float','boolean','any']);
const index=z.object({key:name,fields:z.array(attribute).min(1).max(4)}).strict();
const migration=z.object({
  fromVersion:z.string().max(64).regex(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/),
  removeAttributes:z.array(attribute).min(1).max(32).refine(keys=>new Set(keys).size===keys.length),
}).strict();
const entity=z.object({key:name,attributes:taskcupRecord(attribute,type),indexes:z.array(index).max(8),
  migration:migration.optional()}).strict().superRefine((item,ctx)=>{
  const count=Object.keys(item.attributes).length;
  const unique=(values:string[])=>new Set(values).size===values.length;
  if (count<1 || count>32 || !unique(item.indexes.map(entry=>entry.key)) ||
    item.indexes.some(entry=>!unique(entry.fields) || entry.fields.some(field=>!Object.hasOwn(item.attributes,field) || item.attributes[field]==='any')))
    ctx.addIssue({code:'custom',path:['indexes'],message:'Entity index must use unique scalar attributes'});
  if (item.migration?.removeAttributes.some(key=>Object.hasOwn(item.attributes,key)))
    ctx.addIssue({code:'custom',path:['migration'],message:'Removed attributes must be absent from the new entity'});
});
export const pluginEntityDefinitionsSchema=z.array(entity).max(16).refine(items=>new Set(items.map(item=>item.key)).size===items.length);
export type PluginEntityDefinition=z.infer<typeof entity>;
const revision=taskcupPipeline(idSchema.transform(value=>value.toLowerCase()));
export const pluginEntityNameSchema=name;
export const pluginEntityPutSchema=z.object({value:taskcupRecord(attribute,z.unknown()),revision:revision.optional()}).strict();
export const pluginEntityRemoveSchema=z.object({revision}).strict();
const range=z.discriminatedUnion('operator',[
  z.object({operator:z.enum(['eq','lt','lte','gt','gte']),value:scalar}).strict(),
  z.object({operator:z.literal('between'),lower:scalar,upper:scalar}).strict(),
  z.object({operator:z.literal('beginsWith'),value:z.string().max(256)}).strict(),
]);
export const pluginEntityQuerySchema=pageSchema.extend({
  index:name,matches:z.array(scalar).max(4).default([]),where:range.optional(),direction:z.enum(['asc','desc']).default('asc'),
}).strict();
export type PluginEntityQuery=z.infer<typeof pluginEntityQuerySchema>;
export const pluginEntityRecordSchema=z.object({key:z.string(),value:taskcupRecord(z.string(), z.unknown()),revision}).strict();
