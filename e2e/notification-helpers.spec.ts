import {saveEvidenceScreenshot} from './screenshots';
import type {APIResponse, Page} from '@playwright/test';
import type {Issue, Project} from '../packages/shared/src';
import {expect, projectKey, signIn, test} from './fixtures';

async function response<T>(request: Promise<APIResponse>, status: number): Promise<T> {
  const result = await request;
  const text = await result.text();
  expect(result.status(), text).toBe(status);
  return JSON.parse(text) as T;
}

async function evidence(page: Page, name: string) {
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: width === 390 ? 844 : 960});
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({colorScheme: theme, reducedMotion: 'reduce'});
      await page.evaluate(() => document.fonts.ready);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await saveEvidenceScreenshot(page, `${name}-ru-${width}-${theme}.png`, {fullPage: true});
    }
  }
}

async function chooseIssue(page: Page, issue: Issue) {
  const search = page.getByRole('searchbox', {name: 'Задача', exact: true});
  await search.fill(issue.key);
  await expect(page.getByRole('button', {name: `${issue.key} ${issue.title}`})).toBeVisible();
  await search.press('Enter');
}

test('administrators check notification eligibility and field visibility with keyboard focus in Russian', async ({page, administrator, baseURL}) => {
  const {request} = page;
  const headers = await signIn(request, administrator, baseURL!);
  await response(request.patch('/api/profile', {headers, data: {
    name: administrator.name, language: 'ru', theme: 'system', timeZone: 'Europe/Athens',
  }}), 200);
  const project = await response<Project>(request.post('/api/projects', {headers, data: {
    key: projectKey('DIAG'), name: 'Проверка комплектности поставок',
  }}), 201);
  const issue = await response<Issue>(request.post(`/api/projects/${project.id}/issues`, {headers, data: {
    title: 'Сверить состав оборудования для отгрузки',
  }}), 201);

  await page.goto('/admin/notification-helper');
  await expect(page.getByRole('heading', {name: 'Помощник по уведомлениям'})).toBeVisible();
  await chooseIssue(page, issue);
  const recipientSearch = page.getByRole('searchbox', {name: /Поиск.*Получатель/});
  await expect(recipientSearch).toBeFocused();
  await recipientSearch.fill(administrator.name);
  await page.getByLabel('Получатель', {exact: true}).selectOption(issue.authorId);
  await page.getByRole('button', {name: 'Проверить'}).press('Enter');
  const result = page.getByRole('heading', {name: `Результат для ${issue.key}`});
  await expect(result).toBeFocused();
  await expect(page.getByText('Уведомление предусмотрено', {exact: true})).toBeVisible();
  await expect(page.getByText('У получателя отключены уведомления по почте', {exact: true})).toBeVisible();
  await evidence(page, 'notification-helper');

  await page.goto('/admin/field-helper');
  await expect(page.getByRole('heading', {name: 'Помощник по полям'})).toBeVisible();
  await chooseIssue(page, issue);
  const fieldSearch = page.getByRole('searchbox', {name: 'Поиск по названию поля'});
  await expect(fieldSearch).toBeFocused();
  await page.getByLabel('Поле', {exact: true}).selectOption('dueDate');
  await page.getByRole('button', {name: 'Проверить'}).press('Enter');
  await expect(result).toBeFocused();
  await expect(page.getByText('Поле доступно на встроенном экране', {exact: true})).toHaveCount(3);
  await evidence(page, 'field-helper');
});
