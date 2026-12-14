import { describe, expect, it } from 'vitest';
import { features } from './registry';

const groups = ['users', 'security', 'issues', 'projects', 'integrations', 'system'];
const navigation = features.flatMap((feature) => feature.navigation ?? []);
const pages = features.flatMap((feature) => feature.projectPages ?? []).filter((page) => page.label);
const menus = {
  workspace: navigation.filter((item) => !item.permission).map(({ to, icon }) => ({ id: to, icon })),
  administration: navigation
    .filter((item) => item.permission || ('group' in item && item.group))
    .map(({ to, icon }) => ({ id: to, icon })),
  projectTabs: [
    ...pages.filter((page) => !('settingsNavigation' in page && page.settingsNavigation))
      .map(({ path, icon }) => ({ id: path, icon })),
    { id: 'settings tab', icon: 'settings' },
  ],
  projectSettings: pages.filter((page) => 'settingsNavigation' in page && page.settingsNavigation)
    .map(({ path, icon }) => ({ id: path, icon })),
};

describe('navigation registry', () => {
  it.each(Object.entries(menus))('gives every %s item its own icon', (_, items) => {
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) expect(item.icon, item.id).toBeTruthy();
    const owners = new Map<string, string[]>();
    for (const item of items) owners.set(item.icon!, [...(owners.get(item.icon!) ?? []), item.id]);
    expect([...owners].filter(([, ids]) => ids.length > 1)).toEqual([]);
  });

  it('files every protected administration item under a known group', () => {
    const misplaced = navigation
      .filter((item) => item.permission)
      .filter((item) => !('group' in item) || !groups.includes(String(item.group)))
      .map((item) => item.to);
    expect(misplaced).toEqual([]);
  });

  it('keeps project settings out of the project tab row', () => {
    const tabs = pages.filter((page) => !('settingsNavigation' in page && page.settingsNavigation)).map((page) => page.path);
    expect(tabs).toEqual(expect.arrayContaining(['', 'issues', 'boards', 'reports']));
    expect(tabs.filter((path) => path === 'settings' || path.startsWith('settings/') || ['members', 'permissions', 'custom-fields'].includes(path)))
      .toEqual([]);
  });
});
