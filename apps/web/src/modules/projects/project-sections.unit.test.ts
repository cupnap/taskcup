import {expect, it} from 'vitest';
import {projectSectionsSchema} from '@taskcup/shared';
import {arrangeSections, mergeSavedSections, openSection, type ProjectSection} from './project-sections';

const primary = ['', 'issues', 'boards', 'backlog', 'timeline', 'calendar', 'reports'];
const sections: ProjectSection[] = [
  ...primary.map(id => ({id, label: id, primary: true, group: 'project' as const})),
  ...['releases', 'code'].map(id => ({id, label: id, group: 'development' as const})),
  ...['pages', 'goals'].map(id => ({id, label: id, group: 'project' as const})),
  {id: 'plugins/one/board.tab', label: 'Plugin', group: 'apps'},
];
const room = (limit: number) => (ids: readonly string[], withMenu: boolean) => ids.length + (withMenu ? 1 : 0) <= limit;
const ids = (list: readonly ProjectSection[]) => list.map(({id}) => id);
const arranged = (options: Parameters<typeof arrangeSections>[1], list = sections) => {
  const {bar, menu} = arrangeSections(list, options);
  return {
    bar: ids(bar), overflow: menu && ids(menu.overflow),
    groups: menu && Object.fromEntries(menu.groups.map(entry => [entry.group, ids(entry.sections)])),
  };
};

it('keeps primary sections in the bar and groups the others in the menu', () => {
  expect(arranged({current: 'boards', fits: room(20)})).toEqual({
    bar: primary, overflow: [],
    groups: {development: ['releases', 'code'], project: ['pages', 'goals'], apps: ['plugins/one/board.tab']},
  });
});

it('moves primary sections that do not fit into the menu and keeps the open section visible', () => {
  expect(arranged({current: 'issues', fits: room(4)})).toMatchObject({
    bar: ['', 'issues', 'boards'], overflow: ['backlog', 'timeline', 'calendar', 'reports'],
  });
  expect(arranged({current: 'reports', fits: room(4)})).toMatchObject({
    bar: ['', 'issues', 'reports'], overflow: ['boards', 'backlog', 'timeline', 'calendar'],
  });
  const narrow = arranged({current: 'code', fits: room(1)});
  expect(narrow).toMatchObject({bar: ['code'], overflow: primary});
  expect(narrow.groups?.development).toEqual(['releases']);
});

it('shows a short list without a menu only while all of it fits', () => {
  const few = sections.slice(4, 10);
  expect(arranged({fits: room(6)}, few)).toEqual({bar: ids(few), overflow: undefined, groups: undefined});
  expect(arranged({fits: room(5)}, few)).toMatchObject({
    bar: ['timeline', 'calendar', 'reports'], groups: {development: ['releases', 'code'], project: ['pages']},
  });
});

it('loses no section at any width, for any open section', () => {
  for (const saved of [null, [], ['code', 'removed', '']])
    for (const current of [undefined, ...ids(sections)])
      for (let limit = 0; limit < 15; limit++) {
        const {bar, overflow = [], groups = {}} = arranged({saved, current, fits: room(limit)});
        expect([...bar, ...overflow, ...Object.values(groups).flat()].sort()).toEqual(ids(sections).sort());
        if (current !== undefined) expect(bar).toContain(current);
      }
});

it('applies the saved choice and always leaves the menu to change it', () => {
  expect(arranged({saved: ['code', 'removed', ''], fits: room(20)})).toMatchObject({bar: ['code', ''], overflow: []});
  expect(arranged({saved: ids(sections), fits: room(20)})).toEqual({bar: ids(sections), overflow: [], groups: {}});
});

it('keeps saved sections of other projects in place', () => {
  expect(mergeSavedSections(['issues', ''], ['x', '', 'y', 'issues', 'code'], ['', 'issues', 'code'])).toEqual(['x', 'issues', '', 'y']);
  expect(mergeSavedSections([], ['', 'y'], [''])).toEqual(['y']);
});

it('finds the section a nested page belongs to', () => {
  expect(openSection(sections, '/projects/a', '/projects/a/')).toBe('');
  expect(openSection(sections, '/projects/a', '/projects/a/releases/7')).toBe('releases');
  expect(openSection(sections, '/projects/a', '/projects/a/pages-archive')).toBeUndefined();
  expect(openSection(sections, '/projects/a', '/projects/a/plugins/one/board.tab')).toBe('plugins/one/board.tab');
});

it('accepts every section identifier in the saved preference', () => {
  expect(projectSectionsSchema.safeParse({sections: ids(sections)}).success).toBe(true);
});
