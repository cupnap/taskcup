import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import type {Issue, IssueExportJob, Project} from '../packages/shared/src';
import {expect, projectEvents, projectKey, signIn, test} from './fixtures';
import {captureScreen} from './screen-audit';

test.use({actionTimeout: 8_000});

test('search offers a background export after the synchronous limit, with progress, download and cancellation', async ({
  page, baseURL, administrator,
}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const created = await page.request.post('/api/projects', {
    headers, data: {key: projectKey('EXP'), name: 'Поставка оборудования'},
  });
  expect(created.status(), await created.text()).toBe(201);
  const project = await created.json() as Project;
  const issue = await page.request.post('/api/projects/' + project.id + '/issues', {
    headers, data: {title: 'Проверить номера пломб'},
  });
  expect(issue.status(), await issue.text()).toBe(201);
  const {id: issueId, key: issueKey} = await issue.json() as Issue;
  const q = 'project = ' + project.key + ' ORDER BY key DESC';
  const id = randomUUID();
  const secondId = randomUUID();
  const filePath = '/api/export/jobs/' + id + '/file';
  const file = 'key,title\r\n' + project.key + '-1,Проверить номера пломб\r\n';
  const now = new Date();
  const job: IssueExportJob = {
    id, format: 'csv', state: 'running', total: 200_000, processed: 77_000,
    createdAt: now.toISOString(), expiresAt: null, downloadUrl: null, errorCode: null,
  };
  const second: IssueExportJob = {...job, id: secondId, format: 'xlsx', state: 'queued', total: null, processed: 0};
  await page.route('**/api/query/export?**', route =>
    route.fulfill({status: 422, json: {error: {code: 'TQL_EXPORT_LIMIT', message: 'Лимит экспорта превышен'}}}));
  await page.route('**/api/export/jobs', async route => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().postDataJSON()).toEqual({q, columns: 'key,title', format: 'csv', locale: 'ru'});
    await route.fulfill({status: 202, json: job});
  });
  await page.route('**/api/export/jobs?**', route => route.fulfill({json: {items: [job, second], nextCursor: null}}));
  await page.route('**/api/export/jobs/' + id, route => {
    if (route.request().method() === 'DELETE')
      Object.assign(job, {state: 'cancelled', downloadUrl: null, expiresAt: null});
    return route.fulfill({json: job});
  });
  await page.route('**/api/export/jobs/' + secondId, route => {
    if (route.request().method() === 'DELETE') second.state = 'cancelled';
    return route.fulfill({json: second});
  });
  await page.route('**' + filePath, route => route.fulfill({
    contentType: 'text/csv; charset=utf-8',
    headers: {'Content-Disposition': 'attachment; filename="issues.csv"'},
    body: file,
  }));
  const events = await projectEvents(page, '/search?' + new URLSearchParams({q, columns: 'key,title'}));
  const formats = page.getByRole('button', {name: 'Форматы экспорта'});
  await formats.focus();
  await formats.press('ArrowDown');
  const menu = page.getByRole('menu', {name: 'Форматы экспорта'});
  await expect(menu.getByRole('menuitem', {name: 'CSV — все поля'})).toBeFocused();
  await page.keyboard.press('End');
  await expect(menu.getByRole('menuitem', {name: 'Мои выгрузки'})).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', {name: 'Фоновая выгрузка'});
  const fileFormat = dialog.getByRole('combobox', {name: 'Формат файла'});
  await expect(fileFormat).toBeFocused();
  await captureScreen(page, 'round2-web', 'background-export');
  let markRefreshing!: () => void;
  let resumePolicy!: () => void;
  const refreshing = new Promise<void>(resolve => { markRefreshing = resolve; });
  const policyCanContinue = new Promise<void>(resolve => { resumePolicy = resolve; });
  await page.route(url => url.pathname === '/api/query/export-policy' && url.searchParams.get('q') === q, async route => {
    markRefreshing();
    await policyCanContinue;
    await route.continue();
  });
  try {
    const updated = await page.request.patch('/api/issues/' + issueKey, {headers, data: {labels: ['приёмка']}});
    expect(updated.status(), await updated.text()).toBe(200);
    await events.delivered('issue.updated', [issueId]);
    await refreshing;
    await expect(fileFormat).toBeFocused();
    await expect(dialog.getByRole('button', {name: 'Выгрузить в фоне'})).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  } finally {
    resumePolicy();
  }
  await expect(formats).toBeFocused();
  await page.getByRole('link', {name: 'Скачать CSV', exact: true}).click();
  await expect(page.getByRole('alert')).toContainText('Лимит экспорта');
  await captureScreen(page, 'round2-web', 'export-limit', ['light', 'dark'], async () => {
    const columns = await page.getByRole('button', {name: 'Колонки', exact: true}).boundingBox();
    const exportMenu = await formats.boundingBox();
    expect(columns!.height).toBeLessThanOrEqual(exportMenu!.height + 1);
  });
  await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/query/search' && response.ok()),
    page.getByRole('button', {name:'Найти задачи',exact:true}).click(),
  ]);
  await page.getByRole('button', {name: 'Выгрузить в фоне'}).press('Enter');
  await expect(page.getByRole('heading', {name: 'Мои выгрузки', exact: true})).toBeVisible();
  await expect(page.getByRole('main')).toBeFocused();
  const row = page.getByRole('listitem').filter({has: page.getByRole('heading', {name: 'CSV', exact: true})});
  const pending = page.getByRole('listitem').filter({has: page.getByRole('heading', {name: 'Excel (.xlsx)', exact: true})});
  const progress = row.getByRole('progressbar');
  await expect(progress).toHaveAttribute('value', '77000');
  await expect(progress).toHaveAttribute('max', '200000');
  await captureScreen(page, 'round2-web', 'export-jobs-in-progress');
  await pending.getByRole('button', {name: 'Отменить выгрузку'}).press('Enter');
  await expect(pending.getByRole('status')).toContainText('Отменена');
  job.state = 'completed';
  job.processed = job.total!;
  job.downloadUrl = filePath;
  job.expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();
  const downloadLink = row.getByRole('link', {name: 'Скачать файл'});
  await expect(downloadLink).toHaveAttribute('href', filePath);
  await expect(row.getByText('Файл доступен до', {exact: false})).toBeVisible();
  await captureScreen(page, 'round2-web', 'export-jobs', ['light', 'dark'], async () => {
    await expect(row).toBeInViewport();
  });
  const [download] = await Promise.all([page.waitForEvent('download'), downloadLink.press('Enter')]);
  expect(download.suggestedFilename()).toBe('issues.csv');
  expect(await readFile(await download.path(), 'utf8')).toBe(file);
  await row.getByRole('button', {name: 'Удалить файл'}).press('Enter');
  await expect(row.getByRole('status')).toContainText('Отменена');
  await expect(row.getByRole('status')).toBeFocused();
  await expect(downloadLink).toHaveCount(0);
});

test('a revoked file becomes an export that needs to be regenerated, including after reload', async ({
  page, baseURL, administrator,
}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const id = randomUUID();
  const filePath = '/api/export/jobs/' + id + '/file';
  const job: IssueExportJob = {
    id, format: 'xlsx', state: 'completed', total: 180_000, processed: 180_000,
    createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    downloadUrl: filePath, errorCode: null,
  };
  const quota: IssueExportJob = {
    ...job, id: randomUUID(), format: 'csv', state: 'failed', errorCode: 'EXPORT_STORAGE_LIMIT',
    downloadUrl: null, expiresAt: null,
  };
  await page.route('**/api/export/jobs?**', route => route.fulfill({json: {items: [job, quota], nextCursor: null}}));
  await page.route('**' + filePath, route => {
    Object.assign(job, {state: 'failed', errorCode: 'EXPORT_ACCESS_CHANGED', downloadUrl: null, expiresAt: null});
    return route.fulfill({status: 409, json: {error: {code: 'EXPORT_ACCESS_CHANGED', message: 'Export access changed'}}});
  });
  await page.goto('/exports');
  const row = page.getByRole('listitem').filter({has: page.getByRole('heading', {name: 'Excel (.xlsx)', exact: true})});
  const status = row.getByRole('status');
  const download = row.getByRole('link', {name: 'Скачать файл'});
  await expect(status).toHaveText('Готова');
  await download.press('Enter');
  await expect(status).toHaveText('Нужна новая выгрузка');
  await expect(status).toBeFocused();
  await expect(download).toHaveCount(0);
  await expect(row.getByRole('alert')).toContainText('Доступ к данным выгрузки изменился');
  await expect(page.getByRole('alert').filter({hasText: 'Достигнут лимит хранения'})).toBeVisible();
  await captureScreen(page, 'review-web', 'export-access-changed');
  await page.reload();
  await expect(status).toHaveText('Нужна новая выгрузка');
  await expect(download).toHaveCount(0);
  const profile = await page.request.patch('/api/profile', {
    headers, data: {name: administrator.name, language: 'en', theme: 'system'},
  });
  expect(profile.ok(), await profile.text()).toBeTruthy();
  await page.reload();
  await expect(status).toHaveText('New export required');
  await expect(row.getByRole('alert')).toContainText('Access to the exported data changed');
  await expect(page.getByRole('alert').filter({hasText: 'Export storage limit reached'})).toBeVisible();
  await captureScreen(page, 'review-web', 'export-access-changed', ['light', 'dark'], undefined, 'en');
});
