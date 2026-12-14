export const grants = {
  'webhook.manage': {scope: 'global', sysadmin: true, tokenScope: 'system:admin', audit: true},
  'webhook.project.manage': {scope: 'project', roles: ['admin'], tokenScope: 'project:admin', audit: true},
} as const;

export const events = {};
