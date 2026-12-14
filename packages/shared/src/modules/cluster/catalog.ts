export const grants = {
  'cluster.view': {scope:'global',sysadmin:true,tokenScope:'system:admin',pluginDenied:true},
  'cluster.manage': {scope:'global',sysadmin:true,tokenScope:'system:admin',pluginDenied:true,audit:true},
} as const;

export const events = {};
