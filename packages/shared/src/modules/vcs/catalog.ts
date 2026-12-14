import { z } from 'zod';
import { idSchema } from '../../common';

export const grants = {
  'vcs.manage': {scope:'global',sysadmin:true,audit:true,tokenScope:'system:admin'},
  'vcs.view': {scope:'project',roles:['admin','member','viewer'],tokenScope:'read'},
} as const;

export const events = {
  'vcs.lifecycle.changed': z.object({
    repositoryId:idSchema,projectId:idSchema,
    preventTransitions:z.boolean().optional(),
    changes:z.array(z.object({
      kind:z.enum(['branch.created','commit.created','pull-request.opened','pull-request.merged',
        'pull-request.declined','pull-request.updated']),
      issueIds:z.array(idSchema),
    })),
  }),
  'vcs.delivery.accepted': z.object({deliveryId:idSchema}),
};
