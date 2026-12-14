import type { Action, Project } from '@taskcup/shared';
import { adminGroups, hasAction, hasPermission, type AdminGroup, type NavItem, type ProjectPageEntry, type WebFeature } from './feature';

const byOrder = <T extends { order?: number }>(a: T, b: T) => (a.order ?? 0) - (b.order ?? 0);
const covers = (to: string, pathname: string) => pathname === to || pathname.startsWith(to.replace(/\/$/, '') + '/');

export function sidebarMenus(features: readonly WebFeature[], global?: readonly Action[], project?: readonly Action[]) {
  const items = features.flatMap((feature) => feature.navigation ?? []).sort(byOrder);
  const granted = items.filter((item) => item.permission && hasPermission(item.permission, global, project));
  const administration = granted.length > 0;
  const placed = (item: NavItem) => administration && !!item.group;
  return {
    workspace: items.filter((item) => !item.permission && !placed(item) &&
      (!item.workspacePermission || hasAction(item.workspacePermission, global, project))),
    administration: adminGroups
      .map((group) => ({
        group,
        items: items.filter((item) => item.group === group && (item.permission ? granted.includes(item) : placed(item))),
      }))
      .filter(({ items: entries }) => entries.length > 0),
  };
}

export function currentItem<T extends { to: string }>(items: readonly T[], pathname: string) {
  return items
    .filter((item) => covers(item.to, pathname))
    .sort((a, b) => b.to.length - a.to.length)[0];
}

export function administrationSection(features: readonly WebFeature[], pathname: string):
  { item: NavItem; group: AdminGroup } | undefined {
  if (!pathname.startsWith('/admin/')) return undefined;
  const item = currentItem(features.flatMap((feature) => feature.navigation ?? []), pathname);
  return item?.group ? { item, group: item.group } : undefined;
}

export function projectNavigation(
  pages: readonly ProjectPageEntry[],
  global: readonly Action[] | undefined,
  project: Project,
) {
  const visible = pages
    .filter((page) => page.label && (page.available?.(project) ?? true) &&
      hasAction(page.permission ?? 'project.view', global, project.readActions ?? project.actions))
    .sort(byOrder);
  return {
    tabs: visible.filter((page) => !page.settingsNavigation),
    settings: visible.filter((page) => page.settingsNavigation),
  };
}
