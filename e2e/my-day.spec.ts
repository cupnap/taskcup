import type {IssueOptions} from '../packages/shared/src';
import type {APIRequestContext, APIResponse} from '@playwright/test';
import {expect, projectKey, signIn, taskcupHeaders, test, uniqueEmail} from './fixtures';
import {captureScreen} from './screen-audit';

async function body<T>(request: Promise<APIResponse>, status: number): Promise<T> {
  const result = await request;
  const raw = await result.text();
  expect(result.status(), raw).toBe(status);
  return (raw ? JSON.parse(raw) : undefined) as T;
}

test('my day opens first and turns open work into today, waiting, started and next', async ({page, administrator, baseURL, browser, request}) => {
  test.setTimeout(90_000);
  const headers = await signIn(page.request, administrator, baseURL!);
  const owner = await body<{id: string}>(page.request.get('/api/profile'), 200);
  const project = async (name: string) => body<{id: string}>(page.request.post('/api/projects', {headers, data: {key: projectKey('MD'), name}}), 201);
  const warehouse = await project('Складская логистика');
  const fleet = await project('Ремонт транспорта');
  const options = await body<IssueOptions>(page.request.get(`/api/projects/${warehouse.id}/issue-options`), 200);
  const create = async (projectId: string, title: string, data: object = {}) =>
    body<{id: string; key: string}>(page.request.post(`/api/projects/${projectId}/issues`, {headers, data: {title, assigneeId: owner.id, ...data}}), 201);

  await create(warehouse.id, 'Сдать акт сверки по складу', {dueDate: '2026-12-20'});
  const started = await create(warehouse.id, 'Собрать партию для северного маршрута');
  for (let index = 1; index <= 6; index++) await create(warehouse.id, `Проверить стеллаж ${index}`);
  const urgent = await create(fleet.id, 'Заменить тормозные колодки', {priorityId: options.priorities.find(({position}) => position === 1)!.id});
  await body(page.request.patch(`/api/issues/${started.key}`, {headers, data: {
    statusId: options.statuses.find(({category}) => category === 'in_progress')!.id,
  }}), 200);

  const colleague = {name: 'Вера Кладовщик', email: uniqueEmail('my-day'), password: 'Длинный-Пароль-Склада-721'};
  const {url, userId} = await body<{url: string; userId: string}>(page.request.post('/api/invites', {headers, data: {name: colleague.name, email: colleague.email}}), 201);
  await body(request.post('/api/invites/accept', {headers: taskcupHeaders(baseURL!), data: {token: new URL(url).searchParams.get('token'), password: colleague.password}}), 204);
  await body(page.request.post(`/api/projects/${fleet.id}/members`, {headers, data: {userId, role: 'member'}}), 201);
  const context = await browser.newContext({baseURL, locale: 'ru-RU'});
  const ask = async (request: APIRequestContext) => {
    const sent = await signIn(request, colleague, baseURL!);
    await body(request.post(`/api/issues/${urgent.key}/comments`, {headers: sent, data: {body: 'Какие колодки ставим, передние или задние?'}}), 201);
  };
  await ask(context.request).finally(() => context.close());

  const requests: string[] = [];
  page.on('request', sent => {if (sent.url().includes('/api/views/my-day')) requests.push(sent.method() + ' ' + new URL(sent.url()).pathname);});
  await page.goto('/your-work');
  const section = (name: string) => page.locator('.my-day section').filter({has: page.getByRole('heading', {name, exact: true})});
  await expect(section('Сегодня')).toContainText('Просрочена');
  await expect(section('Ждут ответа')).toContainText('Какие колодки ставим');
  await expect(section('Продолжить')).toContainText('Собрать партию');
  await expect(section('Дальше').getByRole('listitem')).toHaveCount(5);
  await expect(section('Дальше').getByRole('listitem').first()).toContainText('Заменить тормозные колодки');
  await captureScreen(page, 'my-day-screens', 'my-day');
  expect(requests, 'one request opens the page').toHaveLength(1);

  await section('Дальше').getByRole('button', {name: 'Складская логистика'}).click();
  await expect(section('Дальше')).not.toContainText('Заменить тормозные колодки');
  await section('Дальше').getByRole('button', {name: /Показать ещё/}).click();
  await expect(section('Дальше').getByRole('listitem')).toHaveCount(6);

  const line = section('Дальше').getByRole('listitem').filter({hasText: 'Проверить стеллаж 1'});
  await line.getByRole('button', {name: 'На сегодня'}).click();
  const picked = section('Сегодня').getByRole('listitem').filter({hasText: 'Проверить стеллаж 1'});
  await expect(picked).toBeVisible();
  await captureScreen(page, 'my-day-screens', 'my-day-picked', ['light']);
  await page.reload();
  await picked.getByRole('button', {name: 'Убрать'}).click();
  await expect(picked).toHaveCount(0);

  await page.getByRole('link', {name: /Какие колодки ставим/}).click();
  await expect(page).toHaveURL(new RegExp(`/browse/${urgent.key}#comment-`));
});
