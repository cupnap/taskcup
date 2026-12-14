import {saveEvidenceScreenshot} from './screenshots';
import {join} from 'node:path';
import type {Page} from '@playwright/test';
import type {Issue, IssueOptions, Project, QuerySavedFilter} from '../packages/shared/src';
import {expect, projectKey, signIn, test, uniqueEmail} from './fixtures';

async function capture(page: Page, name: string) {
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: width === 390 ? 844 : 960});
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({colorScheme, reducedMotion: 'reduce'});
      await page.evaluate(() => document.fonts.ready);
      await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
      await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe(colorScheme);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await saveEvidenceScreenshot(page, join('query-search', name + '-ru-' + width + '-' + colorScheme + '.png'), {fullPage: true});
    }
  }
  await page.setViewportSize({width: 1440, height: 960});
  await page.emulateMedia({colorScheme: 'light'});
}

test('global basic search combines a cross-project status and text and converts it to TQL', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const projects: Project[] = [];
  for (const name of ['Холодный склад', 'Тёплый склад']) {
    const result = await page.request.post('/api/projects', {headers, data: {key: projectKey('QRY'), name}});
    expect(result.status(), await result.text()).toBe(201);
    projects.push(await result.json() as Project);
  }
  for (const [index, project] of projects.entries()) {
    const path = '/api/projects/' + project.id;
    const options = await page.request.get(path + '/issue-options');
    expect(options.status()).toBe(200);
    const status = (await options.json() as IssueOptions).statuses.find(({name}) => name === 'В работе')!;
    const response = await page.request.post(path + '/issues', {headers, data: {title: 'Инвентаризация · ' + project.name}});
    expect(response.status()).toBe(201);
    const issue = await response.json() as Issue;
    if (index === 0) {
      const changed = await page.request.patch('/api/issues/' + issue.key, {headers, data: {statusId: status.id}});
      expect(changed.status(), await changed.text()).toBe(200);
    }
  }

  await page.goto('/search');
  const basic = page.getByRole('button', {name: 'Простой фильтр'});
  await expect(basic).toBeVisible();
  await basic.click();
  const status = page.getByRole('combobox', {name: 'Статус'});
  await expect(status.getByRole('option', {name: 'В работе'})).toHaveCount(1);
  await status.selectOption({label: 'В работе'});
  const text = page.getByRole('searchbox', {name: 'Поиск по тексту'});
  await text.fill('Инвентаризация');
  const table = page.getByRole('table');
  await expect(table.getByText('Инвентаризация · Холодный склад')).toBeVisible();
  await expect(table.getByText('Инвентаризация · Тёплый склад')).toHaveCount(0);
  await capture(page, 'basic');
  await page.getByRole('button', {name: 'TQL', exact: true}).click();
  await expect(page.getByLabel('Запрос TQL')).toHaveValue(/status = "В работе" AND simpleText ~ "Инвентаризация"/);
});

test('query history restores executed searches after reloading and can be cleared with the keyboard', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  await page.goto('/search');
  const editor = page.getByLabel('Запрос TQL');
  await expect(editor).toBeVisible();
  const query = 'summary ~ "Инвентаризация терминала"';
  await editor.fill(query);
  const results = page.waitForResponse(response => {
    const url = new URL(response.url());
    return response.ok() && url.pathname === '/api/query/search' && url.searchParams.get('q') === query;
  });
  await editor.press('Control+Enter');
  await (await results).finished();
  await expect(page.getByText('Задач по этому запросу нет')).toBeVisible();
  await page.reload();
  const trigger = page.getByRole('button', {name: 'История запросов'});
  await expect(trigger).toBeVisible();
  await trigger.focus();
  await trigger.press('Enter');
  const history = page.getByRole('dialog', {name: 'История запросов'});
  const entry = history.getByRole('button', {name: query, exact: true});
  await expect(entry).toBeFocused();
  await capture(page, 'history');
  await entry.press('Enter');
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue(query);
  await trigger.click();
  await history.getByRole('button', {name: 'Очистить историю'}).press('Enter');
  await expect(history.getByText('Выполненные запросы появятся здесь.')).toBeVisible();
  await history.getByRole('button', {name: 'Закрыть'}).press('Enter');
  await expect(trigger).toBeFocused();
  const profile = await page.request.patch('/api/profile', {
    headers, data: {name: administrator.name, language: 'en', theme: 'system'},
  });
  expect(profile.status(), await profile.text()).toBe(200);
  await page.reload();
  await expect(page.getByRole('button', {name: 'Query history'})).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
});

test('signing out clears the query history of the account and a second account in the same browser starts empty', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const colleague = {name: 'Дежурный второго терминала', email: uniqueEmail('history-shift'), password: 'Длинный-Пароль-704'};
  const invite = await page.request.post('/api/invites', {headers, data: {name: colleague.name, email: colleague.email}});
  expect(invite.status(), await invite.text()).toBe(201);
  const {url} = await invite.json() as {url: string};
  const accepted = await page.request.post('/api/invites/accept', {
    headers, data: {token: new URL(url).searchParams.get('token'), password: colleague.password},
  });
  expect(accepted.status(), await accepted.text()).toBe(204);
  await page.goto('/search');
  const editor = page.getByLabel('Запрос TQL');
  const query = 'summary ~ "Инвентаризация терминала 472"';
  await editor.fill(query);
  const results = page.waitForResponse(response => {
    const target = new URL(response.url());
    return response.ok() && target.pathname === '/api/query/search' && target.searchParams.get('q') === query;
  });
  await editor.press('Control+Enter');
  await (await results).finished();
  const stored = () => page.evaluate(value => Object.keys(localStorage).filter(key => key.startsWith('taskcup.query-history:'))
    .some(key => (JSON.parse(localStorage.getItem(key) ?? '[]') as string[]).includes(value)), query);
  await expect.poll(stored).toBe(true);
  await page.locator('.user-menu summary').click();
  await page.getByRole('button', {name: 'Выйти', exact: true}).click();
  await expect(page).toHaveURL(/\/login/);
  expect(await stored()).toBe(false);
  await signIn(page.request, colleague, baseURL!);
  await page.goto('/search');
  await page.getByRole('button', {name: 'История запросов'}).click();
  const history = page.getByRole('dialog', {name: 'История запросов'});
  await expect(history.getByText(query, {exact: true})).toHaveCount(0);
  await expect(history.getByText('Выполненные запросы появятся здесь.')).toBeVisible();
});

test('system filters list recent issues after navigating to their cards', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const projectResponse = await page.request.post('/api/projects', {
    headers, data: {key: projectKey('SYS'), name: 'Резервная площадка'},
  });
  expect(projectResponse.status(), await projectResponse.text()).toBe(201);
  const project = await projectResponse.json() as Project;
  const issueResponse = await page.request.post('/api/projects/' + project.id + '/issues', {
    headers, data: {title: 'Заменить датчик на рампе'},
  });
  expect(issueResponse.status(), await issueResponse.text()).toBe(201);
  const issue = await issueResponse.json() as Issue;
  await page.goto('/search?q=' + encodeURIComponent('key = ' + issue.key));
  await page.getByRole('link', {name: issue.title, exact: true}).click();
  await expect(page.getByRole('heading', {name: issue.title})).toBeVisible();
  await page.goto('/search');
  await page.getByRole('button', {name: 'Сохранённые фильтры'}).click();
  const library = page.getByRole('dialog', {name: 'Фильтры задач'});
  await library.getByRole('button', {name: 'Системные фильтры'}).click();
  const viewed = library.getByRole('link', {name: 'Недавно просмотренные'});
  await expect(viewed).toBeVisible();
  await expect(library.getByRole('link')).toHaveCount(9);
  await capture(page, 'system-filters');
  await viewed.press('Enter');
  await expect(page.getByRole('heading', {name: 'Недавно просмотренные'})).toBeVisible();
  await expect(page.getByRole('table').getByText(issue.title)).toBeVisible();
});

test('a user grant permits editing a filter, and administration can transfer its ownership', async ({page, browser, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const colleague = {name: 'Пример Сотрудника Склада', email: uniqueEmail('warehouse'), password: 'Пароль-Логистика-543'};
  const inviteResponse = await page.request.post('/api/invites', {headers, data: {name: colleague.name, email: colleague.email}});
  expect(inviteResponse.status(), await inviteResponse.text()).toBe(201);
  const {url, userId} = await inviteResponse.json() as {url: string; userId: string};
  const viewer = await browser.newContext({baseURL});
  try {
    const accepted = await viewer.request.post('/api/invites/accept', {
      headers, data: {token: new URL(url).searchParams.get('token'), password: colleague.password},
    });
    expect(accepted.status(), await accepted.text()).toBe(204);
    await signIn(viewer.request, colleague, baseURL!);

    await page.goto('/search?q=' + encodeURIComponent('created > startOfDay("-7")'));
    await page.getByRole('button', {name: 'Сохранить фильтр'}).click();
    const save = page.getByRole('dialog', {name: 'Сохранить фильтр'});
    const original = 'Недавние проверки грузов';
    await save.getByLabel('Название фильтра').fill(original);
    await save.getByRole('button', {name: 'Добавить получателя'}).click();
    const grantee = save.getByLabel('Получатель доступа');
    await expect(grantee.getByRole('option', {name: 'Роль проекта'})).toHaveCount(1);
    await grantee.selectOption('public');
    await expect(save.getByLabel('Права доступа')).toHaveCount(0);
    await grantee.selectOption('user');
    await save.getByRole('searchbox', {name: 'Найти · Пользователь'}).fill(colleague.name);
    await save.getByLabel('Пользователь', {exact: true}).selectOption({label: colleague.name});
    await save.getByLabel('Права доступа').selectOption('edit');
    await save.getByRole('button', {name: 'Добавить', exact: true}).click();
    await expect(save.getByText(colleague.name, {exact: true})).toBeVisible();
    await capture(page, 'filter-sharing');
    await save.getByRole('button', {name: 'Сохранить', exact: true}).click();
    await expect(page.getByRole('heading', {name: original})).toBeVisible();
    const filterUrl = page.url();
    const editorPage = await viewer.newPage();
    await editorPage.goto(filterUrl);
    await editorPage.getByRole('button', {name: 'Изменить фильтр'}).click();
    const edit = editorPage.getByRole('dialog', {name: 'Изменить фильтр'});
    await expect(edit.getByText('Дополнительный доступ')).toHaveCount(0);
    const renamed = 'Проверки грузов за неделю';
    await edit.getByLabel('Название фильтра').fill(renamed);
    await edit.getByRole('button', {name: 'Сохранить', exact: true}).click();
    await expect(editorPage.getByRole('heading', {name: renamed})).toBeVisible();

    await page.goto('/admin/filters');
    await expect(page.getByRole('heading', {name: 'Управление фильтрами'})).toBeVisible();
    await page.getByRole('searchbox', {name: 'Поиск по названию фильтра'}).fill(renamed);
    const row = page.getByRole('listitem').filter({hasText: renamed});
    await expect(row).toBeVisible();
    await capture(page, 'filter-admin');
    await row.getByRole('button', {name: 'Сменить владельца'}).click();
    const transfer = page.getByRole('dialog', {name: 'Сменить владельца'});
    await transfer.getByRole('searchbox', {name: 'Найти · Новый владелец'}).fill(colleague.name);
    await transfer.getByLabel('Новый владелец', {exact: true}).selectOption({label: colleague.name});
    await capture(page, 'filter-transfer');
    await transfer.getByRole('button', {name: 'Передать фильтр'}).click();
    await expect(page.getByText('Новый владелец назначен.')).toBeVisible();
    const detail = await viewer.request.get('/api' + new URL(filterUrl).pathname.replace('/search/', '/query/'));
    expect(detail.status(), await detail.text()).toBe(200);
    expect((await detail.json() as QuerySavedFilter).ownerId).toBe(userId);
  } finally {
    await viewer.close();
  }
});
