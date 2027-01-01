export const grants = {
  'about.view': {scope:'global',authenticated:true,tokenScope:'read',pluginDenied:true,configurable:false},
  'about.system': {scope:'global',sysadmin:true,tokenScope:'system:admin',pluginDenied:true},
} as const;

export const events = {};
