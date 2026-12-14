import { z } from 'zod';
import { idSchema } from '../../common';

export const grants = {
  'permissions.admin': { audit:true, tokenScope: 'system:admin', directoryToken: true, scope: 'global', sysadmin: true },
  'permissions.manage': { audit:true, tokenScope: 'project:admin', scope: 'project', roles: ['admin'] },
  'permissions.security': { audit:true, tokenScope: 'project:admin', scope: 'project', roles: ['admin'] },
} as const;
export const events = {
  'permissions.changed': z.object({ projectId: idSchema }),
};
