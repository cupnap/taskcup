import { actionRules, type Action, type Project } from '@taskcup/shared';
import type { MessageKey } from './i18n';
import type { ReactNode } from 'react';
import type { IconName } from './ui/icon';
export interface Entry {
  path: string;
  element: ReactNode;
}
export const adminGroups = ['users', 'security', 'issues', 'projects', 'integrations', 'system'] as const;
export type AdminGroup = (typeof adminGroups)[number];
export type Permission = Action | readonly [Action, ...Action[]];
interface NavLinkItem {
  to: string;
  label: MessageKey;
  order: number;
  icon: IconName;
  workspacePermission?: Action;
}
export type NavItem = NavLinkItem & (
  | { permission: Permission; group: AdminGroup }
  | { permission?: undefined; group?: AdminGroup }
);
export type ProjectSectionGroup = 'development';
export interface ProjectPageEntry extends Entry {
  contextPath?: string;
  label?: MessageKey;
  permission?: Action;
  order?: number;
  icon?: IconName;
  // A primary section starts in the project bar; the others start in its More menu.
  primary?: boolean;
  group?: ProjectSectionGroup;
  settingsNavigation?: boolean;
  available?: (project: Project) => boolean;
}
export interface ProjectRedirect {
  from: string;
  to: string;
}
export interface YourWorkPage {
  id: string;
  label: MessageKey;
  permission: Action;
  element: ReactNode;
  order?: number;
}
export interface WebFeature {
  pages?: Entry[];
  publicPages?: (Entry & {sessionIndependent?: boolean})[];
  navigation?: NavItem[];
  projectPages?: ProjectPageEntry[];
  projectRedirects?: ProjectRedirect[];
  yourWorkPages?: YourWorkPage[];
  searchSlot?: ReactNode;
  createSlot?: ReactNode;
  toolbarSlot?: ReactNode;
  profileSlot?: ReactNode;
  announcementSlot?: ReactNode;
  sessionError?: (code: string, retry: () => void) => ReactNode;
}

export function isProjectSettingsPath(path: string) {
  return path === 'settings' || path.startsWith('settings/');
}

export function hasAction(
  action: Action,
  global?: readonly Action[],
  project?: readonly Action[],
) {
  return (
    (actionRules[action].scope === 'project' ? project : global)?.includes(
      action,
    ) ?? false
  );
}
export function hasPermission(
  permission: Permission | undefined,
  global?: readonly Action[],
  project?: readonly Action[],
) {
  if (!permission) return true;
  return (typeof permission === 'string' ? [permission] : permission).some((action) =>
    hasAction(action, global, project),
  );
}
