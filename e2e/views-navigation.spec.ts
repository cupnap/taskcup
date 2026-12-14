import {saveEvidenceScreenshot} from './screenshots';
import type {APIResponse, Page} from '@playwright/test';
import {join} from 'node:path';
import {expect, projectKey, signIn, test} from './fixtures';
import {captureScreen} from './screen-audit';

async function body<T>(request: Promise<APIResponse>, status: number): Promise<T> {
  const result = await request;
  const raw = await result.text();
  expect(result.status(), raw).toBe(status);
  return JSON.parse(raw) as T;
}

async function captureSidebar(page: Page, width: number) {
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({colorScheme, reducedMotion: 'reduce'});
    await saveEvidenceScreenshot(page, join('navigation-screens', `sidebar-settings-ru-${width}-${colorScheme}.png`), {animations: 'disabled'});
  }
  await page.emulateMedia({colorScheme: 'light'});
}

test('visited issues and starred projects appear in Your work and sidebar settings persist', async ({page, administrator, baseURL}) => {
  test.setTimeout(120_000);
  const headers = await signIn(page.request, administrator, baseURL!);
  const owner = await body<{id: string}>(page.request.get('/api/profile'), 200);
  const name = 'Магистральная доставка и складская логистика';
  const boardName = 'График проверок оборудования';
  const title = 'Проверить исправность оборудования на складе к началу смены';
  const project = await body<{id: string}>(page.request.post('/api/projects', {
    headers, data: {key: projectKey('VS'), name},
  }), 201);
  const issue = await body<{key: string}>(page.request.post('/api/projects/' + project.id + '/issues', {
    headers, data: {title, assigneeId: owner.id},
  }), 201);
  await body(page.request.post('/api/projects/' + project.id + '/boards', {
    headers, data: {name: boardName, kind: 'scrum'},
  }), 201);

  await page.goto('/projects/' + project.id);
  await page.getByRole('button', {name: 'Добавить в избранное'}).click();
  await expect(page.getByRole('button', {name: 'Убрать из избранного'})).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(async () => {
    const recent = await body<{items: {id: string}[]}>(page.request.get('/api/views/navigation?mode=recent'), 200);
    return recent.items.some(item => item.id === project.id);
  }).toBe(true);
  await page.goto('/browse/' + issue.key);
  await expect(page.getByText(title, {exact: true}).first()).toBeVisible();
  await expect.poll(async () => {
    const result = await page.request.get('/api/views/recent-issues');
    const payload = await result.json() as {items?: {key: string}[]};
    return payload.items?.some(item => item.key === issue.key);
  }).toBe(true);
  await page.getByRole('button', {name: 'Поиск задач', exact: true}).click();
  await expect(page.locator('.issue-search-popup').getByText(title, {exact: true})).toBeVisible();
  await page.getByRole('searchbox').press('Escape');

  await page.goto('/your-work?section=viewed');
  await expect(page.getByRole('heading', {name: 'Ваша работа'})).toBeVisible();
  const captureWork = (screen: string, entry: string | RegExp) =>
    captureScreen(page, 'navigation-screens', 'your-work-' + screen, undefined, async () => {
      await expect(page.locator('.views-work-tabs [aria-current=page]')).toBeInViewport({ratio: 0.95});
      await expect(page.locator('.views-work-panel').getByRole('link', {name: entry})).toBeVisible();
    });
  await captureWork('viewed', new RegExp(issue.key));
  await page.locator('.views-work-tabs').getByRole('link', {name: 'Избранное'}).click();
  await captureWork('starred', name);
  await page.locator('.views-work-tabs').getByRole('link', {name: 'Недавние'}).click();
  await captureWork('recent', name);
  for (const [tab, screen, entry] of [
    ['Назначено мне', 'assigned', title],
    ['Моё участие', 'worked', title],
    ['Доски', 'boards', boardName],
  ] as const) {
    await page.locator('.views-work-tabs').getByRole('link', {name: tab, exact: true}).click();
    await captureWork(screen, entry);
  }

  const sidebar = page.locator('.sidebar');
  await sidebar.getByRole('button', {name: 'Настроить боковое меню'}).click();
  const settings = page.getByRole('dialog', {name: 'Настроить боковое меню'});
  await captureSidebar(page, 1440);
  await settings.getByRole('button', {name: 'Переместить раздел «Избранное» вверх'}).press('Enter');
  await settings.getByRole('checkbox', {name: 'Недавние'}).uncheck();
  await settings.getByRole('button', {name: 'Сохранить изменения', exact: true}).click();
  await expect(settings).toBeHidden();
  await page.reload();
  await expect(sidebar.getByRole('link', {name: 'Недавние', exact: true})).toHaveCount(0);
  await expect(sidebar.getByRole('link', {name: 'Избранное', exact: true})).toBeVisible();
  await page.setViewportSize({width: 390, height: 844});
  await page.getByRole('button', {name: 'Открыть меню'}).click();
  await page.getByRole('dialog').getByRole('button', {name: 'Настроить боковое меню'}).click();
  await expect(settings.getByRole('checkbox', {name: 'Недавние'})).not.toBeChecked();
  await captureSidebar(page, 390);
});
