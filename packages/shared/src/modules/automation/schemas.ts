import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {taskcupRecord} from '../../validation-record';
import {publicEventNames} from '../../generated/catalog';
import {idSchema, nameSchema, pageSchema} from '../../common';
import {commentVisibilitySchema} from '../comment/schemas';
import {entityPropertyKeySchema} from '../issue-extras/entity-schemas';
import {developmentSignalNames} from '../devops/triggers';
import {pluginProcessRefSchema} from '../plugins/process-extensions';

const text = z.string().max(4000).regex(/^[^\0\p{Cs}]*$/u);
const key = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/).refine(v =>
  !['constructor','prototype','__proto__'].includes(v));
const unique = (list: string[]) => new Set(list).size === list.length;
// Domain modules publish event names through their shared catalog. The remaining names
// describe changes synthesized from issue.updated and the dedicated move event.
export const automationEventNames = [...publicEventNames,...developmentSignalNames,'issue.moved','issue.transitioned','issue.field.changed','issue.assigned',
  'releases.version.created','releases.version.updated','releases.version.released'] as const;
const ids = z.array(idSchema).min(1).max(100).refine(unique);
export const formAutomationTriggers=['forms.attached','forms.submitted','forms.reopened'] as const;
export const formAutomationActions=['forms.attach','forms.copy','forms.status'] as const;
export const automationScopeSchema = z.discriminatedUnion('kind', [
  z.object({kind:z.literal('global')}).strict(),
  z.object({kind:z.literal('projects'),projectIds:ids}).strict(),
]);
const field = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,99}$/);
const extensionName = z.string().regex(/^[a-z][a-z0-9_-]{0,30}\.[a-z][a-z0-9_.-]{0,60}$/);
export const automationTriggerSchema = z.discriminatedUnion('kind', [
  z.object({kind:z.literal('events'),events:z.array(z.enum(automationEventNames)).min(1).max(automationEventNames.length).refine(unique),
    fields:z.array(field).max(50).optional(),from:idSchema.optional(),to:idSchema.optional(),
    boardId:idSchema.optional(),namePattern:text.min(1).max(256).optional(),

    formTemplateIds:z.array(taskcupPipeline(idSchema.transform(id=>id.toLowerCase()))).max(100).refine(unique).optional()}).strict(),
  z.object({kind:z.literal('scheduled'),cron:z.string().trim().min(1).max(100),tql:text.optional()}).strict(),
  z.object({kind:z.literal('manual'),inputs:z.array(z.object({key,label:nameSchema.regex(/^[^\p{Cs}]*$/u),required:z.boolean(),
    type:z.enum(['text','number','boolean'])}).strict()).max(20).refine(inputs=>unique(inputs.map(i=>i.key))).default([])}).strict(),
  z.object({kind:z.literal('extension'),name:extensionName}).strict(),
  z.object({kind:z.literal('webhook'),target:z.enum(['none','payload']).default('none')}).strict(),
]);
const relations=z.enum(['subtasks','parent','epic','stories','linked']);
export const automationConditionSchema = z.discriminatedUnion('kind',[
  z.object({kind:z.literal('field'),field,operator:z.enum(['equals','notEquals','contains','empty','greater','less']),value:text}).strict(),
  z.object({kind:z.literal('smart'),left:text,operator:z.enum(['equals','notEquals','contains','matches','greater','less']),right:text}).strict(),
  z.object({kind:z.literal('tql'),query:text.min(1)}).strict(),
  z.object({kind:z.literal('user'),subject:z.enum(['initiator','actor','assignee','reporter']),principal:text.min(1)}).strict(),
  z.object({kind:z.literal('related'),relation:relations,operator:z.enum(['some','none','all','matchesSome','matchesAll']),
    query:text.min(1).optional()}).strict(),
  z.object({kind:z.literal('attachments'),resource:z.enum(['attachments','forms']),present:z.boolean()}).strict(),
]);
const position = {parent:taskcupNumber().int().min(0).max(63).optional(),lane:z.enum(['then','else']).optional()};
function validValue(input:unknown,depth=0):boolean {
  if(depth>12)return false;
  if(typeof input==='string')return text.safeParse(input).success;
  if(Array.isArray(input))return input.length<=100 && input.every(v=>validValue(v,depth+1));
  if(input && typeof input==='object')return Object.entries(input).every(([k,v])=>
    k.length<=100 && text.safeParse(k).success && !['constructor','__proto__','prototype'].includes(k) && validValue(v,depth+1));
  return input===null || typeof input==='boolean' || (typeof input==='number' && Number.isFinite(input));
}
const fields = taskcupRecord(field,z.unknown()).refine(v=>validValue(v)).refine(v=>Object.keys(v).length>0 && Object.keys(v).length<=50);
const smartName=key.refine(name=>!['now','issue','triggerIssue','createdIssue','lookupIssues','comment','initiator',
  'inputs','changelog','webhookData','worklog','sprint','version','project','webResponse','createdPage','createdBranch'].includes(name));
export const automationStepKinds=['condition','if','branch','comment','edit','transition','assign','create','extension','lookupIssues',
  'forEach','variable','lookupTable','reFetch','log','delay','property','pluginAction'] as const;
export const automationStepSchema = z.discriminatedUnion('kind',[
  z.object({...position,kind:z.literal('condition'),condition:automationConditionSchema}).strict(),
  z.object({...position,kind:z.literal('if'),condition:automationConditionSchema}).strict(),
  z.object({...position,kind:z.literal('lookupIssues'),query:text.min(1)}).strict(),
  z.object({...position,kind:z.literal('branch'),relation:z.enum(['subtasks','parent','epic','stories','linked','created','tql']),query:text.optional()}).strict(),
  z.object({...position,kind:z.literal('comment'),body:text.min(1),visibility:commentVisibilitySchema.optional()}).strict(),
  z.object({...position,kind:z.literal('edit'),fields}).strict(),
  z.object({...position,kind:z.literal('transition'),statusId:idSchema}).strict(),
  z.object({...position,kind:z.literal('assign'),mode:z.enum(['fixed','roundRobin','balanced']),users:ids}).strict(),
  z.object({...position,kind:z.literal('create'),subtask:z.boolean(),fields}).strict(),
  z.object({...position,kind:z.literal('extension'),name:extensionName,config:taskcupRecord(field,text)}).strict(),
  z.object({...position,kind:z.literal('forEach'),variable:smartName,expression:text.min(1)}).strict(),
  z.object({...position,kind:z.literal('variable'),name:smartName,value:text}).strict(),
  z.object({...position,kind:z.literal('lookupTable'),name:smartName,entries:taskcupRecord(text.min(1).max(100),text)
    .refine(entries=>validValue(entries) && Object.keys(entries).length<=100)}).strict(),
  z.object({...position,kind:z.literal('reFetch')}).strict(),
  z.object({...position,kind:z.literal('log'),message:text.min(1)}).strict(),
  z.object({...position,kind:z.literal('delay'),seconds:taskcupNumber().int().min(1).max(604800)}).strict(),
  z.object({...position,kind:z.literal('property'),target:z.enum(['issue','project','actor','assignee','reporter','initiator']).optional(),
    key:entityPropertyKeySchema,value:text}).strict(),
  pluginProcessRefSchema.extend({...position,kind:z.literal('pluginAction')}).strict(),
]);
const steps = z.array(automationStepSchema).min(1).max(64).superRefine((items,ctx)=>{
  items.forEach((step,index)=>{
    const parent = step.parent === undefined ? undefined : items[step.parent];
    if ((step.parent !== undefined && (step.parent >= index || !parent || !['if','branch','forEach'].includes(parent.kind)))
      || (step.lane !== undefined && parent?.kind !== 'if') || (step.kind==='branch' && step.relation==='tql' && !step.query))
      ctx.addIssue({code:'custom',path:[index],message:'Invalid rule branch'});
    if ((step.kind==='condition' || step.kind==='if') && step.condition.kind==='related' &&
      (step.condition.operator.startsWith('matches') && !step.condition.query))
      ctx.addIssue({code:'custom',path:[index,'condition','query'],message:'Provide a query for the related work items'});
  });
});
const organizationName=z.string().trim().min(1).max(100).regex(/^[^\p{Cc}\p{Cs}]+$/u);
const organization={
  folder:organizationName.nullable(),
  labels:z.array(organizationName).max(20).refine(unique),
};
export const automationRuleInputSchema = z.object({name:nameSchema.regex(/^[^\p{Cs}]*$/u),enabled:z.boolean().default(true),
  folder:organization.folder.optional(),labels:organization.labels.optional(),
  allowRuleTrigger:z.boolean().optional(),actorMode:z.enum(['user','automation']).optional(),actorId:idSchema.optional(),ownerId:idSchema.optional(),notifyOnError:z.boolean().default(true),
  scope:automationScopeSchema.optional(),trigger:automationTriggerSchema,steps}).strict();
export const automationRuleSchema = automationRuleInputSchema.extend({...organization,id:idSchema,version:taskcupNumber().int(),
  webhookConfigured:z.boolean().optional(),
  projectId:idSchema.nullable(),scope:automationScopeSchema,actorId:idSchema,ownerId:idSchema});
export const automationRuleUpdateSchema = automationRuleInputSchema.extend({version:taskcupNumber().int().positive()});
export const automationRuleListSchema=pageSchema.extend({folder:organizationName.optional(),label:organizationName.optional()});
export const automationRuleToggleSchema=z.object({version:taskcupNumber().int().min(1).max(2147483647),enabled:z.boolean()}).strict();
export const automationRuleCopySchema=z.object({name:automationRuleInputSchema.shape.name}).strict();
export const automationPortableRuleSchema=automationRuleInputSchema.omit({enabled:true,scope:true,actorId:true,actorMode:true,ownerId:true});
export const automationRuleBundleSchema=z.object({format:z.literal('taskcup-automation'),version:z.literal(1),
  rules:z.array(automationPortableRuleSchema).min(1).max(20)}).strict();
export const automationTemplateSchema=z.object({id:z.enum(['comment-on-create','manual-note','scheduled-follow-up']),rule:automationPortableRuleSchema});
export const automationWebhookSecretSchema=z.object({secret:z.string().regex(/^[\x21-\x7e]{32,128}$/)}).strict();
export const automationWebhookBodySchema=taskcupRecord(z.string(),z.unknown())
  .refine(value=>validValue(value) && JSON.stringify(value).length<=32768);
export type AutomationCondition = z.infer<typeof automationConditionSchema>;
export type AutomationStep = z.infer<typeof automationStepSchema>;
export type AutomationRule = z.infer<typeof automationRuleSchema>;
export type AutomationInput = z.infer<typeof automationRuleInputSchema>;
export const automationManualSchema = z.object({inputs:taskcupRecord(key,taskcupUnion([text,taskcupNumber().finite(),z.boolean()])).default({})}).strict();
export const automationRunSchema = z.object({id:idSchema,ruleId:idSchema,ruleName:z.string(),issueKey:z.string().nullable(),projectId:idSchema.nullable(),issueId:idSchema.nullable(),
  status:z.enum(['queued','success','skipped','failed','limited']),steps:taskcupNumber().int(),code:z.string().nullable(),
  createdAt:z.string(),trace:z.array(z.object({step:taskcupNumber().int(),kind:z.enum(automationStepKinds).optional(),message:z.string().optional(),
    outcome:z.enum(['completed','rolledBack','failed']).optional(),issueId:idSchema.nullable(),issueKey:z.string().nullable().optional()}))});
export type AutomationRun = z.infer<typeof automationRunSchema>;
export const automationMonthlyLimitMax=2147483647;
const monthlyLimit=taskcupNumber().int().min(0).max(automationMonthlyLimitMax).nullable();
export const automationLimitsSchema=z.object({monthlyLimit,version:taskcupNumber().int().min(0).max(2147483647)}).strict();
const monthlyUsage={month:z.string().date(),executions:taskcupNumber().int().nonnegative()};
export const automationUsageSchema=automationLimitsSchema.extend({...monthlyUsage,steps:taskcupNumber(),threshold:taskcupNumber()});
const projectLimits=automationLimitsSchema.extend({inherit:z.boolean()});
export const automationProjectLimitsSchema=z.discriminatedUnion('inherit',[
  projectLimits.extend({inherit:z.literal(true),monthlyLimit:z.null()}),
  projectLimits.extend({inherit:z.literal(false)}),
]);
export const automationProjectUsageSchema=projectLimits.extend({...monthlyUsage,defaultMonthlyLimit:monthlyLimit,limitExhausted:z.boolean()});
export const automationRetentionSettingsSchema=z.object({
  version:taskcupNumber().int().min(0).max(2147483647),days:taskcupNumber().int().min(1).max(3650),
}).strict();
export type AutomationRetentionSettings=z.infer<typeof automationRetentionSettingsSchema>;
