import { expect, it } from 'vitest';
import { features } from '../../registry';

it('offers permissions to project administrators and the scheme catalog to system administrators', () => {
  const tabs = features.flatMap((f) => f.projectPages ?? []);
  expect(tabs.find((tab) => tab.path === 'settings/permissions')).toMatchObject({
    permission: 'permissions.manage',
    label: 'permissions.tab',
  });
  const pages = features.flatMap((f) => f.pages ?? []);
  expect(pages.map((p) => p.path)).toEqual(
    expect.arrayContaining(['admin/permissions', 'admin/permissions/directory']),
  );
  expect(
    features.flatMap((f) => f.navigation ?? []).find((n) => n.to === '/admin/permissions')?.permission,
  ).toBe('permissions.admin');
});
