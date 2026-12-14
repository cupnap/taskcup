import { expect, expectTypeOf, it } from 'vitest';
import dashboardMessages from '../modules/dashboard/messages';
import { collectMessages, type Dictionary, type useText } from './index';

it('names the configurable dashboard field in Russian and English', () => {
  expect(dashboardMessages.customField).toEqual(['Настраиваемое поле', 'Custom field']);
});

it('keeps the same local key independent in two module namespaces', () => {
  const messages = collectMessages([
    ['projects', { title: ['Проекты', 'Projects'] }],
    ['identity', { title: ['Пользователи', 'Users'] }],
  ]);
  expect(messages['projects.title']).toEqual(['Проекты', 'Projects']);
  expect(messages['identity.title']).toEqual(['Пользователи', 'Users']);
});

it('rejects duplicate fully qualified translation keys', () => {
  expect(() =>
    collectMessages([
      ['projects', { title: ['Проекты', 'Projects'] }],
      ['projects', { title: ['Список проектов', 'Project list'] }],
    ]),
  ).toThrow(/projects.title/);
});

it('rejects a key missing from either locale before rendering a page', () => {
  for (const pair of [
    [undefined, 'Workspace'],
    ['Рабочая область'],
    ['Пусто', ' '],
  ]) {
    expect(() =>
      collectMessages([
        ['workspace', { title: pair } as unknown as Dictionary],
      ]),
    ).toThrow(/workspace.title/);
  }
});

it('requires a declared qualified translation key', () => {
  type Key = Parameters<ReturnType<typeof useText>['t']>[0];
  expectTypeOf<'projects.createProject'>().toExtend<Key>();
  expectTypeOf<'projects.noSuchLabel'>().not.toExtend<Key>();
});
