import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {idSchema,pageResultSchema,pageSchema} from '../../common';
import {issueKeySchema,issueSearchTextSchema} from '../issue/schemas';

export const aiSearchSourceSchema=z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
export const aiSearchQuerySchema=pageSchema.extend({
  text:issueSearchTextSchema.refine(value=>value.length>0 && !/[\p{Cs}]/u.test(value)),
  source:aiSearchSourceSchema.optional(),
});
export const aiResourceQuerySchema=pageSchema.extend({issueKey:issueKeySchema});
export const aiSearchItemSchema=z.object({
  id:idSchema,
  source:aiSearchSourceSchema,
  title:z.string(),
  url:z.string(),
  detail:z.string().optional(),
}).strict();
export const aiSearchPageSchema=pageResultSchema(aiSearchItemSchema);
export const aiSemanticSearchInputSchema=aiSearchQuerySchema.pick({text:true,source:true}).strict();
export const aiSemanticSearchOutputSchema=z.object({
  feature:z.literal('semanticSearch'),
  items:z.array(aiSearchItemSchema.extend({similarity:taskcupNumber().min(0).max(1)})).max(20),
}).strict();
export const aiSimilarItemSchema=z.object({
  id:idSchema,
  key:issueKeySchema,
  title:z.string(),
  similarity:taskcupNumber().finite().min(0).max(1),
}).strict();
export type AiSearchItem=z.infer<typeof aiSearchItemSchema>;
export type AiSearchQuery=z.infer<typeof aiSearchQuerySchema>;
export type AiResourceQuery=z.infer<typeof aiResourceQuerySchema>;
