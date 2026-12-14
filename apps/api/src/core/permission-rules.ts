import {actionRules, type Action} from '@taskcup/shared';

export function projectPermissionTable(action: Action) {
  return actionRules[action].extensionRule ? 'permission_extension_rules' : 'permission_rules';
}

// Session capabilities keep newly registered actions away from older replicas sharing this schema.
export const enableProjectExtensionsSql =
  "set_config('taskcup.ecosystem_permissions','on',false),set_config('taskcup.link_permissions','on',false)," +
  "set_config('taskcup.import_permissions','on',false),set_config('taskcup.business_permissions','on',false)," +
  "set_config('taskcup.notification_permissions','on',false),set_config('taskcup.site_export_permissions','on',false)";
