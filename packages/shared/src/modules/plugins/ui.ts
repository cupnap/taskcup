import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';
import {taskcupRecord} from '../../validation-record';
import { idSchema } from '../../common';
import {pluginTextSchema} from './titles';
import { pluginLocalPathSchema } from './local-path';

const label=z.string().trim().min(1).max(120).regex(/^[^\u0000-\u001f\uD800-\uDFFF]*$/u);
const text=z.string().trim().min(1).max(2000).regex(/^[^\u0000\uD800-\uDFFF]*$/u);
const localLabel=pluginTextSchema(label);
const localText=pluginTextSchema(text);
const linkPath=z.string().max(512).regex(/^\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]*$/)
  .refine(value=>!/^\/(?:api|socket\.io|src|node_modules)(?:\/|$)/i.test(value));
const key=z.string().min(1).max(64).regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/)
  .refine(value=>value!=='constructor' && value!=='prototype');
const withUniqueKeys=<T extends {key:string}>(values:T[])=>new Set(values.map(value=>value.key)).size===values.length;
const scalar=taskcupUnion([z.string().max(2000).regex(/^[^\0\p{Cs}]*$/u),taskcupNumber().finite(),z.boolean(),z.null()]);
const scalarRecord=taskcupRecord(key,scalar).refine(values=>Object.keys(values).length<=32);
const displayNodes=[
  z.object({kind:z.literal('heading'),text:localLabel,dataKey:key.optional()}).strict(),
  z.object({kind:z.literal('text'),text:localText,dataKey:key.optional()}).strict(),
  z.object({kind:z.literal('badge'),text:localLabel,tone:z.enum(['neutral','live']).optional(),dataKey:key.optional()}).strict(),
  z.object({kind:z.literal('link'),text:localLabel,path:linkPath}).strict(),
] as const;
export const pluginFieldViewSchema=z.array(z.discriminatedUnion('kind',displayNodes)).min(1).max(8);
const option=z.object({value:taskcupUnion([z.string().max(512).regex(/^[^\0\p{Cs}]*$/u),taskcupNumber().finite()]),label:localLabel}).strict();
export const pluginFieldEditSchema=z.object({
  label:localLabel.optional(),description:localText.optional(),placeholder:localLabel.optional(),
  options:z.array(option).min(1).max(32).refine(items=>new Set(items.map(item=>String(item.value))).size===items.length).optional(),
}).strict();

const uiInput=z.object({
  key,label:localLabel,kind:z.enum(['text','textarea','number','select','checkbox','date','datetime']),
  required:z.boolean().optional(),options:z.array(option).min(1).max(32)
    .refine(items=>new Set(items.map(item=>String(item.value))).size===items.length).optional(),
}).strict().refine(input=>(input.kind==='select')===Boolean(input.options),{path:['options']});
export const pluginUiKitSchema=z.array(z.discriminatedUnion('kind',[
  ...displayNodes,
  z.object({kind:z.literal('table'),key,caption:localLabel,columns:z.array(z.object({key,label:localLabel}).strict())
    .min(1).max(12).refine(withUniqueKeys)}).strict(),
  z.object({kind:z.literal('button'),action:key,text:localLabel}).strict(),
  z.object({kind:z.literal('form'),key,action:key,submit:localLabel,inputs:z.array(uiInput).min(1).max(12).refine(withUniqueKeys)}).strict(),
])).min(1).max(40).refine(items=>{
  const actions=items.flatMap(item=>item.kind==='form' || item.kind==='button'?[item.action]:[]);
  return new Set(actions).size===actions.length;
});
export type PluginUiKit=z.infer<typeof pluginUiKitSchema>;
export type PluginUiInput=z.infer<typeof uiInput>;
export const pluginUiActionsSchema=taskcupRecord(key,pluginLocalPathSchema).refine(actions=>Object.keys(actions).length<=24);
export const pluginUiPathSchema=pluginLocalPathSchema;
export const pluginUiActionKeySchema=key;
export const pluginUiValuesSchema=scalarRecord;
export const pluginUiDataSchema=z.object({
  values:scalarRecord.default({}),
  tables:taskcupRecord(key,z.array(scalarRecord).max(100)).refine(tables=>Object.keys(tables).length<=10).default({}),
}).strict();
export type PluginUiData=z.infer<typeof pluginUiDataSchema>;

const coreFormField=z.enum(['title','description','assigneeId','priorityId','labels','dueDate','resolutionId']);
const formField=taskcupUnion([coreFormField,taskcupPipeline(idSchema.transform(id=>id.toLowerCase()))]);
const formView=z.enum(['create','edit','transition']);
const issueReferenceFields=new Set(['assigneeId','priorityId','resolutionId']);

export const pluginUiModificationSchema=z.object({
  key:z.string().max(80).regex(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/),
  views:z.array(formView).min(1).max(3).refine(views=>new Set(views).size===views.length),
  projectId:idSchema.optional(),issueTypeId:idSchema.optional(),
  field:formField,
  label:localLabel.optional(),description:localText.optional(),hidden:z.literal(true).optional(),
  required:z.literal(true).optional(),readOnly:z.literal(true).optional(),setValue:scalar.optional(),
  options:z.array(option).min(1).max(32).refine(items=>new Set(items.map(item=>String(item.value))).size===items.length).optional(),
  when:z.object({field:formField,value:scalar}).strict().optional(),
}).strict().superRefine((rule,ctx)=>{
  const {label,description,hidden,required,readOnly,setValue,options,field,when}=rule;
  const core=coreFormField.safeParse(field).success;
  const hideable=!core || field==='labels' || field==='dueDate';
  const reference=issueReferenceFields.has(field);
  const validOptions=!core || reference && options?.every(option=>idSchema.safeParse(option.value).success);
  const validValue=!core || setValue===undefined ||
    (reference ? idSchema.safeParse(setValue).success || setValue===null && field!=='priorityId'
    : field==='dueDate' ? setValue===null || z.string().date().safeParse(setValue).success
    : typeof setValue==='string' && (field!=='title' || setValue.trim().length>0 && setValue.length<=255));
  const valid=Boolean(label || description || hidden || required || readOnly || setValue!==undefined || options)
    && (!hidden || hideable && !required && setValue===undefined)
    && (!readOnly || field!=='title' || !rule.views.includes('create') || setValue!==undefined)
    && (setValue===undefined || field!=='description' && when?.field!==field && validValue)
    && (!options || validOptions);
  if (!valid) ctx.addIssue({code:'custom',message:'Incompatible issue form modification'});
});

export type PluginUiModification=z.infer<typeof pluginUiModificationSchema>;
export const pluginUiModificationListSchema=z.array(pluginUiModificationSchema);
export const pluginUiModificationQuerySchema=z.object({
  view:formView,projectId:idSchema,issueTypeId:idSchema,issueId:idSchema.optional(),
}).strict().refine(query=>(query.view!=='create')===Boolean(query.issueId));

export const pluginCatalogItemSchema=z.object({
  name:label,description:z.string().max(2000),version:label,key:label,
}).strict();
