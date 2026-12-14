import {saveEvidenceScreenshot} from './screenshots';
import { type APIResponse, type Locator, type Page } from '@playwright/test';
import type { CustomFieldDefinition, Issue, Project } from '../packages/shared/src';
import { expect, projectKey, signIn, test, type Account } from './fixtures';

async function read<T>(response: APIResponse, status: number): Promise<T> {
  const text = await response.text();
  expect(response.status(), text).toBe(status);
  return JSON.parse(text) as T;
}

async function setup(page: Page, baseURL: string, admin: Account, prefix: string, name: string) {
  const headers = await signIn(page.request, admin, baseURL);
  const project = await read<Project>(await page.request.post('/api/projects', {headers, data: {key: projectKey(prefix), name}}), 201);
  return {headers, project, path: '/projects/' + project.id};
}

async function capture(page: Page, name: string, target?: Locator) {
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: width === 390 ? 844 : 960});
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({colorScheme: theme, reducedMotion: 'reduce'});
      await page.evaluate(() => document.fonts.ready);
      await target?.evaluate(element => element.scrollIntoView({block: 'nearest'}));
      await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await saveEvidenceScreenshot(page, name + '-ru-' + width + '-' + theme + '.png', {animations: 'disabled'});
    }
  }
  await page.setViewportSize({width: 1440, height: 960});
  await page.emulateMedia({colorScheme: 'light'});
}

test('archived projects remain readable and administrators can restore them', async ({page, baseURL, administrator}) => {
  const {headers, path} = await setup(page, baseURL!, administrator, 'ARC', 'Архив приёмки поставок');
  const issue = await read<Issue>(await page.request.post('/api' + path + '/issues', {
    headers, data: {title: 'Сверить акт передачи складского комплекса'},
  }), 201);
  await page.goto(path + '/boards');
  await page.getByRole('button', {name: 'Создать доску'}).click();
  const dialog = page.getByRole('dialog', {name: 'Создать доску'});
  await dialog.getByLabel('Название доски').fill('Приёмка складского комплекса');
  await capture(page, 'board-create');
  await dialog.getByRole('button', {name: 'Создать доску'}).click();
  await expect(dialog).toBeHidden();

  await read(await page.request.patch('/api' + path, {headers, data: {archived: true}}), 200);
  await expect(page.getByText('Проект в архиве', {exact: true})).toBeVisible();
  await expect(page.getByRole('button', {name: 'Создать доску'})).toBeHidden();
  await expect(page.getByRole('button', {name: 'Создать задачу', exact: true})).toBeHidden();
  await capture(page, 'project-archive-boards');

  await page.goto(path + '/settings');
  const restore = page.getByRole('button', {name: 'Вернуть из архива'});
  await expect(restore).toBeVisible();
  await expect(page.getByRole('button', {name: 'Сохранить изменения'})).toBeHidden();
  await capture(page, 'project-archive-settings');

  await page.goto('/browse/' + issue.key);
  await expect(page.getByText('Проект в архиве', {exact: true})).toBeVisible();
  await expect(page.getByRole('heading', {name: issue.title})).toBeVisible();
  await expect(page.getByRole('button', {name: /наблюдать/i})).toBeHidden();
  await expect(page.getByRole('button', {name: 'Создать задачу', exact: true})).toBeHidden();
  await expect(page.getByRole('button', {name: 'Удалить задачу'})).toBeHidden();
  await capture(page, 'project-archive-issue');

  await page.goto(path + '/settings');
  page.once('dialog', prompt => prompt.accept());
  await restore.click();
  await expect(page.getByText('Проект в архиве', {exact: true})).toBeHidden();
  await expect(page.getByRole('button', {name: 'Сохранить изменения'})).toBeVisible();
});

test('a custom field history row shows before and after and a tiny attachment shows its byte count', async ({page, baseURL, administrator}) => {
  const {headers, path} = await setup(page, baseURL!, administrator, 'ACT', 'Документы приёмочной комиссии');
  const field = await read<CustomFieldDefinition>(await page.request.post('/api' + path + '/custom-fields', {
    headers, data: {name: 'Акт приёмки', kind: 'text'},
  }), 201);
  const values = (value: string) => ({extensions: {customFields: {[field.id]: value}}});
  const before = 'Черновик № 17 из журнала склада';
  const after = 'Подписан приёмочной комиссией';
  const issue = await read<Issue>(await page.request.post('/api' + path + '/issues', {
    headers, data: {title: 'Передать акт в архив документов', ...values(before)},
  }), 201);
  const route = '/api/issues/' + issue.key;
  await read(await page.request.patch(route, {headers, data: values(after)}), 200);
  const bytes = Buffer.from('Реестр\n');
  await read(await page.request.post(route + '/attachments', {
    headers, multipart: {file: {name: 'реестр.txt', mimeType: 'text/plain', buffer: bytes}},
  }), 201);
  await page.goto('/browse/' + issue.key);
  const attachment = page.locator('.issue-attachment-info').filter({hasText: 'реестр.txt'});
  await expect(attachment).toContainText(`${bytes.length} Б`);
  await capture(page, 'attachment-bytes', attachment);
  await page.getByRole('button', {name: 'История', exact: true}).click();
  const change = page.locator('.issue-activity-item').filter({hasText: after});
  await expect(change).toContainText('Изменено поле «Акт приёмки»');
  await expect(change).toContainText(before);
  await expect(change).toContainText(after);
  await capture(page, 'issue-custom-field-history', change);
});
