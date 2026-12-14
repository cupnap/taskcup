import { z } from 'zod';
import { idSchema } from '../../common';
import { roleSchema } from './schemas';
export const grants = {
  'project.members.view': { tokenScope: 'read',
    scope: 'project',
    roles: ['admin', 'member', 'viewer'],
    sysadmin: true,
  },
  'project.members.manage': { audit:true, tokenScope: 'project:admin',
    scope: 'project',
    roles: ['admin'],
    sysadmin: true,
  },
} as const;
export const events = {
  'project.member.changed': z.object({
    projectId: idSchema,
    userId: idSchema,
    role: roleSchema.nullable(),
  }),
};
