import { z } from 'zod';
import { idSchema } from '../../common';
import {identityAccountOperationSchema} from './schemas';

export const grants = {
  'account.self': {pluginDenied:true, tokenScope: 'read', scope: 'global', authenticated: true },
  'admin.users.manage': {pluginDenied:true, audit:true, tokenScope: 'system:admin', scope: 'global', sysadmin: true },
  'identity.personal-data.report': {scope: 'global', authenticated: true, pluginCredential: true, configurable: false},
} as const;
export const events = {
  'identity.preferences.changed': z.object({ userId: idSchema }),
  'session.revoked': z.object({ userId: idSchema }),
  'identity.account.changed': z.object({
    userId: idSchema,
    operation: identityAccountOperationSchema,
  }),
  'identity.directory-policy.changed': z.object({}),
};
export const publicEvents = ['identity.account.changed', 'identity.directory-policy.changed'] as const;
