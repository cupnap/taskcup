import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {idSchema} from '../../common';

export const commentVisibilitySchema = z.discriminatedUnion('type', [
  z.object({type:z.literal('public')}).strict(),
  z.object({type:z.literal('internal')}).strict(),
  z.object({type:z.literal('role'),id:z.string().regex(/^[a-z0-9-]{1,80}$/i)}).strict(),
  z.object({type:z.literal('group'),id:idSchema}).strict(),
]);
export type CommentVisibility = z.infer<typeof commentVisibilitySchema>;
export const commentVisibilityOptionSchema = z.object({visibility:commentVisibilitySchema,name:z.string().optional()});
export const commentOrderSchema = z.enum(['newest','oldest']);
const quickReactions = new Map([
  ['👍','thumbs-up'],['❤','heart'],['😄','laugh'],['🎉','celebrate'],['👀','eyes'],['🤔','thinking'],
]);
const quickReactionKeys = new Set(quickReactions.values());
const emoji = new RegExp('^\\p{RGI_Emoji}$','v');
export const commentReactionSchema = taskcupPipeline(z.string().max(32)
  .transform(value => quickReactions.get(value.replaceAll('\ufe0f','')) ?? value))
  .refine(value => quickReactionKeys.has(value) || emoji.test(value),'Choose one emoji reaction')
  .describe('One Unicode emoji or one of thumbs-up, heart, laugh, celebrate, eyes and thinking');
export const commentReactionCountSchema = z.object({reaction:commentReactionSchema,count:taskcupNumber().int().positive(),reacted:z.boolean()});

// Internal routing metadata. Subscribers must authorize against this and the current comment.
export const commentEventAccessSchema = z.object({
  kind:z.enum(['internal','role','group']), target:z.string().nullable(), projectId:idSchema,
}).strict();
export type CommentEventAccess = z.infer<typeof commentEventAccessSchema>;
