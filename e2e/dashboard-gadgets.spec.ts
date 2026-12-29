import {saveEvidenceScreenshot} from './screenshots';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import type { DashboardWidget } from '../packages/shared/src';
import { expect, projectKey, signIn, test, uniqueTag } from './fixtures';

async function screenshots(page: Page, name: string) {
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 960 });
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
      await expect.poll(() => page.evaluate(() => ({
        theme: getComputedStyle(document.documentElement).colorScheme,
        overflow: document.documentElement.scrollWidth > window.innerWidth,
      }))).toEqual({ theme, overflow: false });
      await saveEvidenceScreenshot(page, join('dashboard-screens', `${name}-ru-${width}-${theme}.png`), {fullPage: true});
    }
  }
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.emulateMedia({ colorScheme: 'light' });
}

test('system dashboard is the fallback and its layout is reachable in administration', async ({page, administrator, baseURL}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  await page.request.patch('/api/profile', {headers, data: {name: administrator.name, language: 'ru', theme: 'system'}});
  await page.goto('/dashboards');
  await expect(page.getByRole('heading', {name: 'Системный дашборд', exact: true})).toBeVisible();
  await expect(page.getByRole('heading', {name: 'Приветствие', exact: true})).toBeVisible();
  await screenshots(page, 'system');
  await page.goto('/admin/dashboards/system');
  await expect(page.getByRole('link', {name: 'Системный дашборд', exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'Изменить', exact: true}).click();
  await expect(page.getByLabel('Колонки дашборда')).toBeVisible();
  await screenshots(page, 'system-edit');
  await page.getByRole('button', {name: 'Отмена', exact: true}).click();
});

test('dashboard gadgets, favorites and copy work by keyboard', async ({page, administrator, baseURL}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  await page.request.patch('/api/profile', {headers, data: {name: administrator.name, language: 'ru', theme: 'system'}});
  const name = 'Сводка экспедиции ' + uniqueTag();
  const result = await page.request.post('/api/dashboards', {headers, data: {name, columns: 2}});
  expect(result.status(), await result.text()).toBe(201);
  const {id} = await result.json() as {id: string};
  await page.goto('/dashboards/' + id);
  await page.getByRole('button', {name: 'Изменить', exact: true}).click();
  await page.getByRole('button', {name: 'Добавить виджет', exact: true}).click();
  let dialog = page.getByRole('dialog', {name: 'Добавить виджет', exact: true});
  await expect(dialog.getByRole('listitem')).toHaveCount(34);
  await screenshots(page, 'gadget-catalog');
  await dialog.getByRole('searchbox', {name: 'Найти виджет'}).fill('форматир');
  await expect(dialog.getByRole('listitem')).toHaveCount(1);
  await dialog.getByRole('button', {name: 'Добавить Заметка с форматированием', exact: true}).press('Enter');
  dialog = page.getByRole('dialog', {name: 'Заметка с форматированием', exact: true});
  await dialog.getByRole('textbox', {name: 'Текст виджета'}).fill('Проверить готовность северной колонны.');
  await screenshots(page, 'gadget-editor');
  await dialog.getByRole('button', {name: 'Добавить виджет', exact: true}).press('Enter');
  await page.getByRole('button', {name: 'Сохранить изменения', exact: true}).click();
  await expect(page.getByText('Проверить готовность северной колонны.')).toBeVisible();
  const dashboardToolbar = page.locator('.dashboard-toolbar');
  await dashboardToolbar.getByRole('button', {name: 'Добавить в избранное', exact: true}).press('Enter');
  await expect(dashboardToolbar.getByRole('button', {name: 'Убрать из избранного', exact: true})).toHaveAttribute('aria-pressed', 'true');
  const favorites = page.getByRole('combobox', {name: 'Выбрать дашборд'}).locator('optgroup[label="Избранные дашборды"]');
  await expect(favorites.getByRole('option', {name})).toHaveCount(1);
  await screenshots(page, 'favorites');
  await page.getByLabel('Настройки дашборда', {exact: true}).press('Enter');
  await page.getByRole('button', {name: 'Копировать дашборд', exact: true}).press('Enter');
  dialog = page.getByRole('dialog');
  await dialog.getByLabel('Название дашборда').fill(name + ' · копия');
  await screenshots(page, 'copy');
  await dialog.getByRole('button', {name: 'Копировать дашборд', exact: true}).press('Enter');
  await expect(page.getByRole('heading', {name: name + ' · копия', exact: true})).toBeVisible();
  await expect(page.getByText('Проверить готовность северной колонны.')).toBeVisible();
  await screenshots(page, 'copy-result');
});

test('data gadgets display issue and project information with localized, responsive chart controls', async ({page, administrator, baseURL}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  await page.request.patch('/api/profile', {headers, data: {name: administrator.name, language: 'ru', theme: 'system'}});
  const key = projectKey('LOG');
  const project = await page.request.post('/api/projects', {headers, data: {key, name: 'Транспортная команда · северный маршрут'}});
  expect(project.status(), await project.text()).toBe(201);
  const {id: projectId} = await project.json() as {id: string};
  const today = new Date().toISOString().slice(0, 10);
  const issue = await page.request.post('/api/projects/' + projectId + '/issues', {headers, data: {
    title: 'Принять гусеничные тягачи на перевалочной базе', labels: ['северная логистика'], dueDate: today,
  }});
  expect(issue.status(), await issue.text()).toBe(201);
  const {key: issueKey} = await issue.json() as {key: string};
  const source = {kind: 'tql', q: 'project = ' + key} as const;
  const filter = await page.request.post('/api/query/filters', {headers, data: {name: 'Северный маршрут', q: source.q}});
  expect(filter.status(), await filter.text()).toBe(201);
  const {id: filterId} = await filter.json() as {id: string};
  const favorited = await page.request.patch('/api/query/filters/' + filterId, {headers, data: {favorite: true}});
  expect(favorited.status(), await favorited.text()).toBe(200);
  const widgets: DashboardWidget[] = [
    {id: randomUUID(), column: 0, kind: 'recentlyCreated', source, days: 14, interval: 'day'},
    {id: randomUUID(), column: 1, kind: 'heatMap', source, field: 'labels'},
    {id: randomUUID(), column: 0, kind: 'calendar', source, includeVersions: true},
    {id: randomUUID(), column: 1, kind: 'labels', source},
    {id: randomUUID(), column: 1, kind: 'favoriteFilters'},
    {id: randomUUID(), column: 1, kind: 'quickLinks', links: [{label: 'На поисковую страницу', href: '/search'}]},
  ];
  const dashboard = await page.request.post('/api/dashboards', {headers, data: {
    name: 'Контроль задач северного маршрута', columns: 2, widgets,
  }});
  expect(dashboard.status(), await dashboard.text()).toBe(201);
  const {id} = await dashboard.json() as {id: string};
  await page.goto('/dashboards/' + id);
  await expect(page.getByRole('article', {name: 'Избранные фильтры'}).getByRole('link', {name: 'Северный маршрут'})).toBeVisible();
  await expect(page.getByRole('article', {name: 'Быстрые ссылки'}).getByRole('link', {name: 'На поисковую страницу'})).toHaveAttribute('href', '/search');
  await expect(page.getByRole('article', {name: 'Тепловая карта задач'}).getByText('северная логистика')).toBeVisible();
  await screenshots(page, 'data-gadgets-chart');
  await page.getByRole('article', {name: 'Новые задачи по периодам'}).getByRole('button', {name: 'Таблица'}).press('Enter');
  await expect(page.getByRole('table', {name: 'Новые задачи по периодам'})).toBeVisible();
  const calendar = page.getByRole('article', {name: 'Календарь задач и выпусков'});
  await calendar.getByLabel(/записей: 1/).press('Enter');
  await expect(calendar.getByRole('link', {name: new RegExp(issueKey)})).toBeVisible();
  await screenshots(page, 'data-gadgets');
  const nextMonth = calendar.getByRole('button', {name: 'Следующий месяц'});
  await nextMonth.press('Enter');
  const outsideWindow = page.waitForResponse(response =>
    response.url().includes('/api/dashboards/' + id + '/widgets/') && new URL(response.url()).searchParams.has('month'));
  await nextMonth.press('Enter');
  expect((await outsideWindow).status()).toBe(200);
  await calendar.getByRole('button', {name: 'Текущий месяц'}).press('Enter');
  await expect(calendar.getByLabel(/записей: 1/)).toBeVisible();
});
