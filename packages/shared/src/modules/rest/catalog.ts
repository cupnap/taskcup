import {z} from 'zod';
import {taskcupRecord} from '../../validation-record';
import {idSchema} from '../../common';

export const grants = {};

export const events = {
  'rest.bulk.created': z.object({
    actorId:idSchema,
    projectIds:idSchema.array().min(2).max(50),
    issueIds:idSchema.array().min(2).max(50),
    issueProjects:taskcupRecord(idSchema,idSchema),
    mentions:taskcupRecord(idSchema,idSchema.array()).optional(),
  }),
  'rest.rank.changed': z.object({
    projectId:idSchema,
    actorId:idSchema,
    issueIds:idSchema.array().min(2).max(50),
    rebalancedIssueIds:idSchema.array(),
  }),
};

export const publicEvents = ['rest.bulk.created','rest.rank.changed'] as const satisfies readonly (keyof typeof events)[];
export const projectFanoutEvents = ['rest.bulk.created'] as const satisfies readonly (typeof publicEvents)[number][];
