import {renderToStaticMarkup} from 'react-dom/server';
import {MemoryRouter} from 'react-router-dom';
import {expect, it, vi} from 'vitest';
import {directoryGlobalGrantActionSchema} from '@taskcup/shared';
import {Language} from '../../i18n';
import {GlobalGrants} from './GlobalGrants';

vi.mock('../../ui/hooks', async original => ({
  ...(await original<typeof import('../../ui/hooks')>()),
  useResource: () => ({data: {items: directoryGlobalGrantActionSchema.options.map(action => ({
    action, allUsers: false, groupIds: [], groups: [],
  }))}}),
}));

it('only shows global grant editors for permissions the app enforces', () => {
  for (const [language, applied, pending] of [
    ['ru', ['Просмотр пользователей', 'Администратор доступа пользователей'], ['Массовое изменение задач', 'Управление подписками групп на фильтры']],
    ['en', ['Browse users', 'User access administrator'], ['Bulk change issues', 'Manage group filter subscriptions']],
  ] as const) {
    const html = renderToStaticMarkup(<MemoryRouter><Language value={language}><GlobalGrants /></Language></MemoryRouter>);
    expect(html.match(/<summary>/g)).toHaveLength(4);
    for (const label of applied) expect(html).toContain(label);
    for (const label of pending) expect(html).not.toContain(label);
  }
});
