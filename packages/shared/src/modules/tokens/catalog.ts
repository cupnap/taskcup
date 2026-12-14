const noEscalation = 'An API token must not issue, revoke or administer credentials';
export const grants = {
  'tokens.self': {pluginDenied:true, audit:true,scope:'global', authenticated:true, sessionOnly:noEscalation},
  'tokens.admin': {pluginDenied:true, audit:true,scope:'global', sysadmin:true, sessionOnly:noEscalation},
  'tokens.accounts': {pluginDenied:true, audit:true,scope:'global', sysadmin:true, sessionOnly:noEscalation},
} as const;
export const events = {};
