import type { Permission } from '../../feature';

export const overviewPermission = [
  'tokens.admin', 'tokens.accounts', 'webhook.manage', 'mail.admin', 'vcs.manage', 'plugins.configure', 'chat.admin', 'mcp.manage',
] as const satisfies Permission;
