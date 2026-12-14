import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {aiBacklogItemSchema} from '../ai/schemas';
import {automationRuleInputSchema} from '../automation/schemas';

const index=taskcupNumber().int().min(0).max(11);
export const aiApplyAutomationSchema=z.object({
  confirm:z.literal(true),rule:automationRuleInputSchema,
}).strict();
export const aiApplyBacklogSchema=z.object({
  confirm:z.literal(true),
  indexes:z.array(index).min(1).max(12).refine(values=>new Set(values).size===values.length),
  edits:z.array(aiBacklogItemSchema.pick({title:true,description:true}).extend({index}).strict()).max(12)
    .refine(values=>new Set(values.map(value=>value.index)).size===values.length).optional(),
}).strict();
export type AiApplyBacklog=z.infer<typeof aiApplyBacklogSchema>;
