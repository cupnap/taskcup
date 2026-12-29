import type {Dashboard} from '../packages/shared/src';
import {chooseWidget} from './dashboard-widgets';
import {expect, signIn, taskcupHeaders, test, uniqueEmail} from './fixtures';

test('an administrator can edit the shared dashboard, and everyone else gets an own default copy', async ({page, browser, administrator, baseURL}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  await page.request.patch('/api/profile', {headers, data: {name: administrator.name, language: 'ru', theme: 'system'}});
  await page.goto('/dashboards');
  await page.getByRole('button', {name: 'Изменить', exact: true}).click();
  const audience = page.getByRole('dialog', {name: 'Для кого изменить?', exact: true});
  await audience.getByRole('button', {name: 'Для всех'}).click();
  await expect(page.getByLabel('Название дашборда')).toHaveValue('Системный дашборд');
  await expect(page).toHaveURL(/\/dashboards$/);
  await page.getByRole('button', {name: 'Отмена', exact: true}).click();

  const account = {name: 'Пример Кладовщика', email: uniqueEmail('dashboard'), password: 'Складской-Пароль-517'};
  const invite = await page.request.post('/api/invites', {headers, data: {email: account.email, name: account.name}});
  expect(invite.status(), await invite.text()).toBe(201);
  const {url} = await invite.json() as {url: string};
  const member = await browser.newPage({baseURL});
  const accepted = await member.request.post('/api/invites/accept', {
    headers: taskcupHeaders(baseURL!), data: {token: new URL(url).searchParams.get('token'), password: account.password},
  });
  expect(accepted.status(), await accepted.text()).toBe(204);
  const memberHeaders = await signIn(member.request, account, baseURL!);
  await member.request.patch('/api/profile', {headers: memberHeaders, data: {name: account.name, language: 'ru', theme: 'system'}});
  await member.goto('/dashboards');
  await member.getByRole('button', {name: 'Добавить виджет', exact: true}).click();
  const own = member.getByRole('dialog', {name: 'Настроить под себя?', exact: true});
  await expect(own.getByRole('button', {name: 'Для всех'})).toHaveCount(0);
  await own.getByRole('button', {name: 'Только для меня'}).click();
  await expect(member.getByRole('heading', {name: 'Мой дашборд', exact: true})).toBeVisible();
  await member.getByRole('dialog', {name: 'Добавить виджет', exact: true}).press('Escape');
  await expect(member.getByRole('button', {name: 'Добавить виджет', exact: true})).toBeFocused();
  await chooseWidget(member, 'Мои задачи в работе');
  await expect(member.getByLabel('Переместить «Мои задачи в работе»')).toBeFocused();
  await member.getByRole('button', {name: 'Сохранить изменения', exact: true}).click();
  await expect(member.getByRole('button', {name: 'Изменить', exact: true})).toBeVisible();
  const {id} = await (await member.request.get('/api/dashboards/default')).json() as {id: string};
  await expect(member).toHaveURL(new RegExp('/dashboards/' + id + '$'));
  const saved = await (await member.request.get('/api/dashboards/' + id)).json() as Dashboard;
  expect(saved).toMatchObject({name: 'Мой дашборд', share: {kind: 'private'}});
  expect(saved.widgets.map(({kind}) => kind)).toContain('inProgress');
  await member.close();
});
