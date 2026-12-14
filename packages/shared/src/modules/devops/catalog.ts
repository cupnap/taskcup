import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';
import { idSchema } from '../../common';
import { devopsExecutionStatusSchema, devopsKindSchema } from './schemas';

export const grants = {
  'devops.publish': {scope:'project',roles:['admin'],tokenScope:'write',tokenOnly:true,audit:true,pluginDenied:true},
  'devops.security': {scope:'project',roles:['admin','member'],tokenScope:'read'},
  'devops.retention.manage': {scope:'global',sysadmin:true,tokenScope:'system:admin',audit:true,pluginDenied:true},
} as const;

export const events = {
  'devops.changed': z.object({
    projectId:idSchema,
    captures:z.array(z.object({
      id:idSchema,
      kind:devopsKindSchema,
      issueIds:z.array(idSchema),
      linkedIssueIds:z.array(idSchema),
      revision:taskcupNumber().int().nonnegative(),
      signalRevision:taskcupNumber().int().nonnegative().optional(),
      status:devopsExecutionStatusSchema.optional(),
      deleted:z.boolean(),
    })),
  }),
};

export const publicEvents = ['devops.changed'] as const;
