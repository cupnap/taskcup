import { z } from 'zod';
import { idSchema } from '../../common';

export const grants = {
  'mfa.admin.verify': {scope: 'global', sysadmin: true, audit: true, sessionOnly: 'Administrator verification uses an interactive session'},
  'mfa.factors.manage': {scope: 'global', authenticated: true, audit: true, tokenScope: 'read'},
  'mfa.policy.manage': {scope: 'global', sysadmin: true, audit: true, tokenScope: 'system:admin'},
} as const;

// Account events are private. Project webhook subscriptions do not expose
// credential or device activity.
export const events = {
  'mfa.security.notice': z.object({
    userId: idSchema,
    kind: z.enum(['new-device', 'password-changed', 'token-created', 'factor-changed', 'factor-reset','oauth-refresh-reuse','oauth-code-reuse']),
  }),
  'mfa.policy.changed': z.object({}),
};
