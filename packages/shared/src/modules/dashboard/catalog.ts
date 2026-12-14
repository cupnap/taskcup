import { z } from 'zod';
import { idSchema } from '../../common';

export const grants = {
  'dashboard.view': { tokenScope: 'read', scope: 'global', authenticated: true },
  'dashboard.manage': { tokenScope: 'write', scope: 'global', authenticated: true },
  'dashboard.system.manage': { tokenScope: 'system:admin', scope: 'global', sysadmin: true, audit: true, pluginDenied: true },
} as const;
export const events = {
  'dashboard.system.changed': z.object({ dashboardId: idSchema, actorId: idSchema }),
};
export const publicEvents = ['dashboard.system.changed'] as const;
