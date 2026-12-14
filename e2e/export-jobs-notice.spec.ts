import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import type {Notification, Project} from '../packages/shared/src';
import {expect, projectKey, signIn, test} from './fixtures';
import {captureScreen} from './screen-audit';

test('a completed background export can be downloaded from the notification bell', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const projectResponse = await page.request.post('/api/projects', {
    headers, data: {key: projectKey('EXP'), name: 'Комплектация отгрузок'},
  });
  expect(projectResponse.status(), await projectResponse.text()).toBe(201);
  const {id, key} = await projectResponse.json() as Project;
  const title = '=Сверить код комплектации';
  const issueResponse = await page.request.post('/api/projects/' + id + '/issues', {headers, data: {title}});
  expect(issueResponse.status(), await issueResponse.text()).toBe(201);
  const query = new URLSearchParams({q: 'project = ' + key, columns: 'key,title'});
  await page.goto('/search?' + query);
  await page.getByRole('button', {name: 'Форматы экспорта'}).click();
  await page.getByRole('menuitem', {name: 'Фоновая выгрузка…'}).click();
  const form = page.getByRole('dialog', {name: 'Фоновая выгрузка'});
  await form.getByRole('button', {name: 'Выгрузить в фоне'}).click();
  await expect(page.getByRole('heading', {name: 'Мои выгрузки', exact: true})).toBeVisible();
  await expect(page.getByRole('link', {name: 'Скачать файл'})).toBeVisible({timeout: 20_000});
  const bell = page.getByRole('button', {name: 'Уведомления', exact: true});
  const notification = page.getByRole('link', {name: 'Выгрузка задач готова', exact: true});
  await captureScreen(page, 'round2-web', 'export-ready-notification', ['light', 'dark'], async () => {
    if (!await notification.isVisible()) await bell.click();
    await expect(notification).toBeInViewport();
  });
  const [download] = await Promise.all([page.waitForEvent('download'), notification.click()]);
  expect(await readFile(await download.path(), 'utf8')).toContain(key + "-1,'" + title);
});

test('the notification bell explains a change in export file access', async ({page, baseURL, administrator}) => {
  await signIn(page.request, administrator, baseURL!);
  const downloadUrl = '/api/export/jobs/' + randomUUID() + '/file';
  const item: Notification = {
    id: randomUUID(), createdAt: new Date().toISOString(), read: false, issue: null, actor: null, changes: [],
    exportJob: {downloadUrl},
  };
  await page.route('**/api/notifications?**', route => route.fulfill({json: {items: [item], nextCursor: null}}));
  await page.route('**/api/notifications/' + item.id + '/read', route => {
    item.read = true;
    return route.fulfill({status: 204});
  });
  await page.route('**' + downloadUrl, route => route.fulfill({
    status: 409, json: {error: {code: 'EXPORT_ACCESS_CHANGED', message: 'Export access changed'}},
  }));
  await page.goto('/search');
  await page.getByRole('button', {name: 'Уведомления', exact: true}).click();
  const panel = page.getByRole('region', {name: 'Уведомления'});
  await panel.getByRole('link', {name: 'Выгрузка задач готова', exact: true}).press('Enter');
  await expect(panel.getByRole('alert')).toContainText('Доступ к данным выгрузки изменился');
  await expect(panel.getByRole('link', {name: 'Нужна новая выгрузка'})).toBeFocused();
  const markRead = panel.getByRole('button', {name: 'Отметить прочитанным'});
  const refreshed = page.waitForResponse(response =>
    response.url().includes('/api/notifications?') && response.status() === 200,
  );
  await markRead.click();
  await refreshed;
  await expect(markRead).toHaveCount(0);
  await expect(panel.getByRole('alert')).toContainText('Доступ к данным выгрузки изменился');
  await expect(panel.getByRole('link', {name: 'Нужна новая выгрузка'})).toBeFocused();
  await captureScreen(page, 'review-web', 'export-notification-access');
});
