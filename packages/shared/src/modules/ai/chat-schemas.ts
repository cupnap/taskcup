import {localeSchema} from '../localization/schemas';
import {z} from 'zod';
import {dateTimeCheck} from '../../validation';
import {idSchema,pageResultSchema,pageSchema} from '../../common';
import {createIssueSchema,issueKeySchema} from '../issue/schemas';
import {aiSearchItemSchema} from './search-schemas';

const text=(max:number)=>z.string().trim().min(1).max(max).regex(/^[^\0\p{Cs}]*$/u);
export const aiChatPromptSchema=z.object({
  prompt:text(4000),language:localeSchema.default('en'),
  issueKey:issueKeySchema.optional(),projectId:idSchema.optional(),conversationId:idSchema.optional(),
}).strict();

export const aiChatActionDraftSchema=z.discriminatedUnion('type',[
  z.object({type:z.literal('create'),projectId:idSchema,title:createIssueSchema.shape.title,description:text(4000).optional()}).strict(),
  z.object({type:z.literal('edit'),issueKey:issueKeySchema,title:createIssueSchema.shape.title.optional(),description:text(4000).optional()}).strict(),
  z.object({type:z.literal('comment'),issueKey:issueKeySchema,body:text(4000)}).strict(),
  z.object({type:z.literal('transition'),issueKey:issueKeySchema,statusId:idSchema}).strict(),
]);
export const aiChatActionSchema=z.object({
  proposal:aiChatActionDraftSchema,
  issueVersion:z.string().regex(/^\d+$/).nullable(),
  targetId:idSchema.nullable(),
  targetProjectId:idSchema,
  targetLabel:z.string(),
}).strict();
export const aiChatPageSchema=pageSchema.extend({conversationId:idSchema.optional()});
export const aiChatRowSchema=z.object({
  id:idSchema,conversationId:idSchema,createdAt:z.string().check(dateTimeCheck),
}).strict();
export const aiChatHistorySchema=pageResultSchema(aiChatRowSchema);
export const aiChatDecisionSchema=z.object({decision:z.enum(['confirm','reject'])}).strict();
export const aiChatOutputSchema=z.object({
  feature:z.literal('chat'),text:text(12000),sources:z.array(aiSearchItemSchema).max(12),
  action:aiChatActionSchema.nullable(),
}).strict();
export type AiChatPrompt=z.infer<typeof aiChatPromptSchema>;
export type AiChatAction=z.infer<typeof aiChatActionSchema>;
export type AiChatRow=z.infer<typeof aiChatRowSchema>;
export type AiChatPage=z.infer<typeof aiChatPageSchema>;
