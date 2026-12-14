import type {APIResponse} from '@playwright/test';
import type {Issue, Project} from '../packages/shared/src';
import {expect, projectKey, signIn, test, uniqueEmail} from './fixtures';
import {captureScreen} from './screen-audit';

async function created<T>(response: APIResponse): Promise<T> {
  const body = await response.text();
  expect(response.status(), body).toBe(201);
  return JSON.parse(body) as T;
}

test('grouping stays personal across project views, spaces and browsers', async ({page, browser, administrator, baseURL}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const createProject = async (name: string) => created<Project>(await page.request.post('/api/projects', {
    headers, data: {key: projectKey('GROUP'), name},
  }));
  const first = await createProject('Приёмка лабораторных приборов');
  const second = await createProject('Поверка резервных датчиков');
  const path = '/projects/' + first.id;
  await page.goto(path + '/issues');
  const group = page.getByRole('combobox', {name: 'Группировка'});
  await group.selectOption('status');
  await expect(group).toHaveValue('status');
  const views = page.getByRole('navigation', {name: 'Навигация проекта'});
  await views.getByRole('link', {name: 'Календарь', exact: true}).click();
  await views.getByRole('link', {name: 'Задачи', exact: true}).click();
  await expect(group).toHaveValue('status');
  await page.goto('/projects/' + second.id + '/issues');
  await expect(group).toHaveValue('status');

  const context = await browser.newContext({baseURL});
  try {
    await signIn(context.request, administrator, baseURL!);
    const other = await context.newPage();
    await other.goto(path + '/issues');
    await expect(other.getByRole('combobox', {name: 'Группировка'})).toHaveValue('status');
  } finally {
    await context.close();
  }

  const viewer = {name: 'Пример Просматривающего', email: uniqueEmail('list-viewer'), password: 'Пароль-проверки-2027'};
  const invite = await created<{url: string; userId: string}>(await page.request.post('/api/invites', {
    headers, data: {name: viewer.name, email: viewer.email},
  }));
  const viewerContext = await browser.newContext({baseURL});
  try {
    const accepted = await viewerContext.request.post('/api/invites/accept', {
      headers, data: {token: new URL(invite.url).searchParams.get('token'), password: viewer.password},
    });
    expect(accepted.status()).toBe(204);
    await created(await page.request.post('/api' + path + '/members', {
      headers, data: {userId: invite.userId, role: 'viewer'},
    }));
    await signIn(viewerContext.request, viewer, baseURL!);
    const other = await viewerContext.newPage();
    await other.goto(path + '/issues');
    const otherGroup = other.getByRole('combobox', {name: 'Группировка'});
    await expect(otherGroup).toHaveValue('');
    await otherGroup.selectOption('labels');
    await expect(otherGroup).toHaveValue('labels');
    await page.reload();
    await expect(group).toHaveValue('status');
  } finally {
    await viewerContext.close();
  }
});

test('grouping includes all list fields and shows a multi-label issue in each group', async ({page, administrator, baseURL}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const project = await created<Project>(await page.request.post('/api/projects', {
    headers, data: {key: projectKey('LIST'), name: 'Техническое обслуживание склада'},
  }));
  const path = '/projects/' + project.id;
  const title = 'Подготовить журнал поверки оборудования';
  const issue = await created<Issue>(await page.request.post('/api' + path + '/issues', {
    headers, data: {title, labels: ['калибровка', 'склад']},
  }));
  await created<Issue>(await page.request.post('/api' + path + '/issues', {
    headers, data: {title: 'Проверить вентиляцию'},
  }));
  await page.goto(path + '/issues');
  const group = page.getByRole('combobox', {name: 'Группировка'});
  await expect(group.locator('option')).toHaveText([
    'Без группировки', 'Спринт', 'Метки', 'Исполнитель', 'Статус', 'Приоритет', 'Эпик', 'Родитель', 'Тип',
    'Компонент', 'Версия исправления', 'Затронутая версия', 'Категория',
  ]);
  await group.selectOption('labels');
  for (const label of ['калибровка', 'склад']) {
    const section = page.locator('tbody').filter({has: page.getByRole('rowheader', {name: label, exact: true})});
    await expect(section.getByRole('row').filter({hasText: issue.key})).toHaveCount(1);
  }
  await expect(page.getByRole('rowheader', {name: 'Без меток'})).toBeVisible();
  await captureScreen(page, 'grouping-screens', 'grouped-list', undefined,
    async () => expect(page.getByRole('rowheader', {name: 'калибровка'})).toBeVisible());
  await group.selectOption('');
  await expect(page.getByRole('button', {name: title})).toHaveCount(1);
  await page.reload();
  await expect(group).toHaveValue('');
});
