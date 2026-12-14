import {taskcupNumber,idSchema} from '@taskcup/shared';
import {z} from 'zod';
import type {RuleCheckpoint} from './interpreter';

const legacyFrame = z.object({
  issueId:idSchema.nullable(),projectId:idSchema.nullable(),parent:taskcupNumber().int().nonnegative().optional(),
  lane:z.enum(['then','else']),after:taskcupNumber().int().min(-1),remaining:z.array(idSchema).max(100).default([]),
});
const legacyCheckpoint = z.object({
  sessionId:idSchema,issueId:idSchema,frames:z.array(legacyFrame).min(1).max(512),
  createdId:idSchema.optional(),lookupIds:z.array(idSchema).max(500),
});

export function restoreAgentCheckpoint(checkpoint:RuleCheckpoint|null,input:unknown):RuleCheckpoint|null {
  if (checkpoint || input===undefined) return checkpoint;
  const legacy=legacyCheckpoint.safeParse(input);
  if (!legacy.success) return null;
  const {sessionId,issueId,frames,createdId,lookupIds}=legacy.data;
  return {
    frames:frames.flatMap(({remaining,after,...frame})=>[
      ...remaining.reverse().map(id=>({...frame,issueId:id,projectId:null,next:0})),
      {...frame,next:after+1},
    ]),
    variables:{},createdId:createdId??null,lookupIds,sourceIssueIds:[...new Set([issueId,...(createdId?[createdId]:[])])],
    agent:{sessionId,issueId},delayedSeconds:0,now:new Date().toISOString(),
  };
}
