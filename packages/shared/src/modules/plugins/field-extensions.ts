import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {idSchema, nameSchema} from '../../common';
import {pluginTextSchema} from './titles';
import {pluginLocalPathSchema} from './local-path';
import {pluginFieldEditSchema,pluginFieldViewSchema} from './ui';

const extensionKey = z.string().max(36).regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
const pluginKey = z.string().max(80).regex(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/);
const title = nameSchema.regex(/^[^\p{Cs}]*$/u);
const argumentName = z.string().max(24).regex(/^[a-z][a-zA-Z0-9_]*$/);
const argument = z.string().max(256).regex(/^[^\0\p{Cs}]*$/u);
const distinctKeys = <T extends {key:string}>(items:T[]) => new Set(items.map(({key})=>key)).size===items.length;

export const pluginFieldTypeRefSchema = z.object({pluginKey,key:extensionKey}).strict();
export const pluginFieldKindSchema = z.enum(['text','textarea','number','date','datetime','url']);
const issueSource=z.enum(['issue.title','issue.number','issue.labels']);
const scalar=taskcupUnion([z.string().max(512).regex(/^[^\0\p{Cs}]*$/u),taskcupNumber().finite(),z.boolean()]);
const fieldValidationExpression=z.object({
  source:z.enum(['value','length']),
  operator:z.enum(['equals','notEquals','greaterThan','greaterOrEqual','lessThan','lessOrEqual','beginsWith','endsWith','contains']),
  operand:scalar,message:pluginTextSchema(title),
}).strict();
export const pluginFieldValueExpressionSchema=z.discriminatedUnion('operator',[
  z.object({operator:z.literal('value'),source:issueSource.exclude(['issue.labels'])}).strict(),
  z.object({operator:z.literal('length'),source:issueSource.exclude(['issue.number'])}).strict(),
  z.object({operator:z.literal('upper'),source:issueSource.exclude(['issue.number','issue.labels'])}).strict(),
  z.object({operator:z.literal('lower'),source:issueSource.exclude(['issue.number','issue.labels'])}).strict(),
]);
export type PluginFieldValueExpression=z.infer<typeof pluginFieldValueExpressionSchema>;
const fieldType = z.object({
  key:extensionKey,
  title:pluginTextSchema(title),
  kind:pluginFieldKindSchema,
  validation:z.object({min:taskcupNumber().finite().optional(),max:taskcupNumber().finite().optional(),
    maxLength:taskcupNumber().int().positive().max(20000).optional(),
    expression:fieldValidationExpression.optional()}).strict().optional(),
  display:z.enum(['text','code','badge']).optional(),
  view:pluginFieldViewSchema.optional(),edit:pluginFieldEditSchema.optional(),
  valueExpression:pluginFieldValueExpressionSchema.optional(),
}).strict();
function checkFieldType({kind,validation,edit,valueExpression,view}:z.infer<typeof fieldType>,ctx:z.RefinementCtx) {
  const {min,max,maxLength,expression}=validation??{};
  if ((min!==undefined || max!==undefined) && (kind!=='number' || min!==undefined && max!==undefined && min>max))
    ctx.addIssue({code:'custom',path:['validation'],message:'Numeric bounds require a number field and an ordered range'});
  if (maxLength!==undefined && !['text','textarea','url'].includes(kind))
    ctx.addIssue({code:'custom',path:['validation','maxLength'],message:'Length requires a text or URL field'});
  const invalidOption=edit?.options?.some(option=>(kind==='number')!==(typeof option.value==='number') ||
    !['text','number','textarea'].includes(kind));
  if (invalidOption || (valueExpression && edit))
    ctx.addIssue({code:'custom',path:['edit'],message:'Choose edit controls compatible with the storage type'});
  if (view?.some(node=>'dataKey' in node && node.dataKey!==undefined && node.dataKey!=='value'))
    ctx.addIssue({code:'custom',path:['view'],message:'Custom field views may bind only the field value'});
  if (valueExpression) {
    const number=valueExpression.operator==='length' || valueExpression.source==='issue.number';
    if (number ? kind!=='number' : kind!=='text' && kind!=='textarea')
      ctx.addIssue({code:'custom',path:['valueExpression'],message:'The expression output must match the field storage type'});
    if (validation)
      ctx.addIssue({code:'custom',path:['validation'],message:'Calculated values are checked by the expression type'});
    if (kind==='text' && (valueExpression.operator==='upper' || valueExpression.operator==='lower'))
      ctx.addIssue({code:'custom',path:['valueExpression'],message:'Case conversion requires textarea storage'});
  }
  if (expression) {
    const operandType=expression.source==='length' || kind==='number'?'number':'string';
    if (typeof expression.operand!==operandType || operandType==='number' &&
      ['beginsWith','endsWith','contains'].includes(expression.operator) || kind==='number' && expression.source==='length')
      ctx.addIssue({code:'custom',path:['validation','expression'],message:'Choose a comparison operand compatible with the field type'});
  }
}
export const pluginFieldTypeSchema = fieldType.superRefine(checkFieldType);
export const installedPluginFieldTypeSchema = fieldType.extend({pluginKey}).superRefine(checkFieldType);
export type PluginFieldTypeRef = z.infer<typeof pluginFieldTypeRefSchema>;
export type PluginFieldType = z.infer<typeof pluginFieldTypeSchema> & {pluginKey:string};

const queryFunction = z.object({
  key:extensionKey,arguments:z.array(argumentName).max(8).refine(items=>new Set(items).size===items.length),
  path:pluginLocalPathSchema.optional(),precomputedOnly:z.literal(true).optional(),
}).strict().refine(value=>!value.precomputedOnly || !value.path,{
  path:['path'],message:'A precomputed query function is published by the app before it is searched',
});
export const pluginFieldExtensionProperties = {
  fieldTypes:z.array(pluginFieldTypeSchema).max(32).refine(distinctKeys).optional(),
  queryFunctions:z.array(queryFunction).max(32).refine(distinctKeys).optional(),
};
export const pluginQueryFunctionKeySchema = extensionKey;
export const pluginQueryResultLimit = 20000;
export const pluginQueryBodyBytes = 800000;
const computationKey = z.object({arguments:z.array(argument).max(8)}).strict();
const normalizedId = taskcupPipeline(idSchema.transform(id=>id.toLowerCase()));
const queryIssueIds = z.array(normalizedId);
const distinctIssueIds = (ids:string[]) => new Set(ids).size===ids.length;
export const pluginQueryResultSchema = z.object({
  issueIds:queryIssueIds.max(pluginQueryResultLimit).refine(distinctIssueIds),
}).strict();
const precomputationWrite=computationKey.extend({expectedRevision:normalizedId.optional()});
export const pluginQueryPrecomputationSchema = taskcupUnion([
  precomputationWrite.merge(pluginQueryResultSchema),
  precomputationWrite.extend({limitExceeded:z.literal(true),
    issueIds:queryIssueIds.length(pluginQueryResultLimit+1).refine(distinctIssueIds).optional()}),
]);
export const pluginQueryPrecomputationDeleteSchema = computationKey.extend({expectedRevision:normalizedId});
export const pluginQueryPrecomputationEntrySchema = computationKey.extend({
  id:z.string().regex(/^[a-f0-9]{64}$/),expiresAt:z.string(),revision:normalizedId,
});
