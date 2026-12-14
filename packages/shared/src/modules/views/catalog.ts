export const grants = {
  'views.personal.read': {scope: 'global', authenticated: true, tokenScope: 'read', pluginDenied: true},
  'views.personal.write': {scope: 'global', authenticated: true, tokenScope: 'write', pluginDenied: true},
} as const;
export const events = {};
