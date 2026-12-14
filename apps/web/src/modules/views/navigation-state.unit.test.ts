import {expect, it} from 'vitest';
import {changesNavigation} from './navigation-state';

it('refreshes shortcuts after a navigation target is changed, removed, trashed or starred', () => {
  for (const path of ['/boards/b1?version=3', '/dashboards/d1', '/plans/p1', '/query/filters/f1', '/projects/p1',
    '/projects/p1/trash', '/projects/p1/trash/team', '/projects/p1/star'])
    expect(changesNavigation({method: 'DELETE', path}), path).toBe(true);
  expect(changesNavigation({method: 'PATCH', path: '/boards/b1'})).toBe(true);
});

it('keeps shortcuts for reads and for changes inside a target', () => {
  expect(changesNavigation({method: 'GET', path: '/boards/b1'})).toBe(false);
  for (const path of ['/boards/b1/sprints/s1', '/projects/p1/issues', '/projects/p1/members/u1', '/views/navigation/visits',
    '/issues/SHIP-1'])
    expect(changesNavigation({method: 'POST', path}), path).toBe(false);
});
