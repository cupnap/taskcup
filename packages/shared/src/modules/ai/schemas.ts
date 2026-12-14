import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {localeSchema, type AppLocale} from '../localization/schemas';
import {z} from 'zod';
import {dateTimeCheck, urlCheck} from '../../validation';
import {idSchema} from '../../common';
import {createIssueSchema,issueKeySchema as issueKey} from '../issue/schemas';
import {automationRuleInputSchema} from '../automation/schemas';
import {dashboardWidgetSchema} from '../dashboard/schemas';
import {aiSimilarItemSchema,aiSemanticSearchInputSchema,aiSemanticSearchOutputSchema} from './search-schemas';
import {aiChatOutputSchema,aiChatPromptSchema} from './chat-schemas';
import {aiJobErrorSchema} from './job-errors';

export * from './search-schemas';
export * from './chat-schemas';
export {aiJobErrorSchema} from './job-errors';

const text=(limit:number)=>z.string().trim().min(1).max(limit).regex(/^[^\0]*$/);
const singleLine=(limit:number)=>text(limit).regex(/^[^\r\n]*$/);
export const aiProviderSchema=z.enum(['openai','anthropic','ollama']);
export const aiEmbeddingProviderSchema=z.enum(['openai','ollama']);
export const aiGenerationFeatureSchema=z.enum([
  'description','summary','tql','breakdown','definition','releaseNotes','similar',
  'chat','agent','automationDraft','projectInsights','backlogDraft','semanticSearch',
]);
export const aiFeatureSchema=z.enum([...aiGenerationFeatureSchema.options,'relatedResources','search']);
const features=z.array(aiFeatureSchema).max(aiFeatureSchema.options.length)
  .refine(items=>new Set(items).size===items.length);
const keyInput=z.string().regex(/^[\x21-\x7e]+$/).max(4096).nullable().optional()
  .describe('Omit to keep the key, or use null to remove it');
const config=z.object({
  version:taskcupNumber().int().min(1).max(2147483647),
  enabled:z.boolean(),
  features,
  monthlyUserCredits:taskcupNumber().int().min(1).max(1000000),
  monthlySiteCredits:taskcupNumber().int().min(1).max(100000000),
  provider:aiProviderSchema.nullable(),
  endpoint:z.string().trim().check(urlCheck).max(2048).nullable(),
  model:singleLine(200).nullable(),
  embeddingModel:singleLine(200).nullable(),
  embeddingProvider:aiEmbeddingProviderSchema.nullable(),
  embeddingEndpoint:z.string().trim().check(urlCheck).max(2048).nullable(),
}).strict();

export const aiSettingsSchema=config.extend({keyConfigured:z.boolean(),embeddingKeyConfigured:z.boolean()});
export const aiSettingsInputSchema=config.partial({embeddingProvider:true,embeddingEndpoint:true}).extend({
  apiKey:keyInput,embeddingApiKey:keyInput,
});
export const aiAvailabilitySchema=z.object({enabled:z.boolean(),features:z.array(aiFeatureSchema)}).strict();
const request=z.object({language:localeSchema.default('en')}).strict();
export const aiDescriptionModeSchema=z.enum(['draft','rewrite','concise','formal','casual','proofread']);
const publicJobFeatures=[
  request.extend({feature:z.literal('description'),issueKey,mode:aiDescriptionModeSchema,draft:text(12000).optional()}),
  request.extend({feature:z.literal('summary'),issueKey}),
  request.extend({feature:z.literal('similar'),issueKey}),
  request.extend({feature:z.literal('tql'),prompt:text(3000)}),
  request.extend({feature:z.literal('breakdown'),issueKey}),
  request.extend({feature:z.literal('definition'),term:singleLine(500),issueKey:issueKey.optional()}),
  request.extend({feature:z.literal('releaseNotes'),projectId:idSchema,versionId:idSchema}),
  request.extend({feature:z.literal('automationDraft'),projectId:idSchema,prompt:text(4000)}),
  request.extend({feature:z.literal('projectInsights'),projectId:idSchema,dashboardId:idSchema.optional(),prompt:text(2000).optional()}),
  request.extend({feature:z.literal('backlogDraft'),projectId:idSchema,prompt:text(16000)}),
  request.merge(aiSemanticSearchInputSchema).extend({feature:z.literal('semanticSearch')}),
] as const;
const aiJobByFeature=z.discriminatedUnion('feature',[
  ...publicJobFeatures,
  aiChatPromptSchema.extend({feature:z.literal('chat'),previousTurnId:idSchema.optional()}),
  request.extend({feature:z.literal('agent'),sessionId:idSchema,version:taskcupNumber().int().positive().max(2147483647)}),
]);
const draftSimilarity=request.extend({
  feature:z.literal('similar'),
  draft:z.object({projectId:idSchema,title:createIssueSchema.shape.title}).strict(),
});
export const aiJobInputSchema=taskcupUnion([aiJobByFeature,draftSimilarity]);
export const aiPublicJobInputSchema=taskcupUnion([z.discriminatedUnion('feature',publicJobFeatures),draftSimilarity]);
export const aiBreakdownItemSchema=z.object({title:singleLine(255),description:text(4000)}).strict();
export const aiBacklogItemSchema=aiBreakdownItemSchema.extend({kind:z.enum(['epic','story']),epicIndex:taskcupNumber().int().min(0).max(11).optional()});
export const aiOutputSchema=z.discriminatedUnion('feature',[
  z.object({feature:z.literal('description'),text:text(16000)}).strict(),
  z.object({feature:z.literal('summary'),text:text(16000)}).strict(),
  z.object({feature:z.literal('similar'),items:z.array(aiSimilarItemSchema).max(20)}).strict(),
  z.object({feature:z.literal('tql'),query:text(8000)}).strict(),
  z.object({feature:z.literal('breakdown'),items:z.array(aiBreakdownItemSchema).min(1).max(12)}).strict(),
  z.object({feature:z.literal('definition'),text:text(6000)}).strict(),
  z.object({feature:z.literal('releaseNotes'),text:text(16000)}).strict(),
  aiChatOutputSchema,
  z.object({feature:z.literal('agent'),text:text(12000)}).strict(),
  z.object({feature:z.literal('automationDraft'),rule:automationRuleInputSchema}).strict(),
  z.object({feature:z.literal('projectInsights'),text:text(12000),chart:z.object({
    title:singleLine(255),groupBy:z.enum(['status','priority','type','assignee']),
    points:z.array(z.object({label:singleLine(255),count:taskcupNumber().int().nonnegative()}).strict()).max(50),
  }).strict().nullable(),widget:dashboardWidgetSchema.optional(),generatedAt:z.string().check(dateTimeCheck).optional()}).strict(),
  z.object({feature:z.literal('backlogDraft'),items:z.array(aiBacklogItemSchema).min(1).max(12)}).strict(),
  aiSemanticSearchOutputSchema,
]);
export const aiJobStatusSchema=z.enum(['queued','running','succeeded','failed']);
export const aiJobSchema=z.object({
  id:idSchema,feature:aiGenerationFeatureSchema,status:aiJobStatusSchema,
  output:aiOutputSchema.nullable(),error:aiJobErrorSchema.nullable(),
}).strict();
export const aiChatTurnSchema=z.object({
  id:idSchema,conversationId:idSchema,prompt:text(4000).nullable(),createdAt:z.string().check(dateTimeCheck),
  decision:z.enum(['confirm','reject']).nullable(),resultKeys:z.array(issueKey),job:aiJobSchema,
}).strict();
const meters=z.object({credits:taskcupNumber().int().nonnegative(),inputTokens:taskcupNumber().int().nonnegative(),outputTokens:taskcupNumber().int().nonnegative()}).strict();
export const aiUsageSchema=z.object({
  month:z.string().regex(/^\d{4}-\d{2}$/),
  user:meters.extend({limit:taskcupNumber().int().positive()}),
}).strict();
export const aiAdminUsageSchema=aiUsageSchema.extend({site:meters.extend({limit:taskcupNumber().int().positive()})});
export type AiSettings=z.infer<typeof aiSettingsSchema>;
export type AiSettingsInput=z.infer<typeof aiSettingsInputSchema>;
export type AiFeature=z.infer<typeof aiFeatureSchema>;
export type AiGenerationFeature=z.infer<typeof aiGenerationFeatureSchema>;
export type AiJobInput=z.infer<typeof aiJobInputSchema>;
export type AiJob=z.infer<typeof aiJobSchema>;
export type AiChatTurn=z.infer<typeof aiChatTurnSchema>;
export type AiOutput=z.infer<typeof aiOutputSchema>;
export type AiAvailability=z.infer<typeof aiAvailabilitySchema>;
export type AiUsageResult=z.infer<typeof aiUsageSchema>;
export type AiAdminUsage=z.infer<typeof aiAdminUsageSchema>;

export function aiJobLanguage(locale:AppLocale|undefined):AppLocale {
  return locale ?? 'en';
}
