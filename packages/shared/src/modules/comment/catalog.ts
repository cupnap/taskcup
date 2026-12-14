import {z} from 'zod';
import {idSchema} from '../../common';
import {commentEventAccessSchema, commentReactionSchema} from './schemas';

export const grants = {
  'comment.edit.own': { tokenScope: 'write',scope: 'project', roles: ['admin', 'member']},
  'comment.edit.any': { tokenScope: 'write',scope: 'project', roles: ['admin']},
  'comment.pin': {tokenScope:'write',scope:'project',roles:['admin','member']},
  'comment.react': {tokenScope:'write',scope:'project',roles:['admin','member','viewer']},
} as const;

const commentEvent = z.object({
  projectId:idSchema, issueId:idSchema, commentId:idSchema, actorId:idSchema,
  commentAccess:commentEventAccessSchema.optional(),
});
export const events = {
  'comment.pin.changed':commentEvent.extend({pinned:z.boolean()}),
  'comment.reaction.changed':commentEvent.extend({reaction:commentReactionSchema,reacted:z.boolean()}),
};
export const publicEvents = ['comment.pin.changed','comment.reaction.changed'] as const satisfies readonly (keyof typeof events)[];
