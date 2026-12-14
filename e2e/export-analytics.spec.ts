import {saveEvidenceScreenshot} from './screenshots';
import type {Page} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {expect, projectKey, signIn, test} from './fixtures';

async function inspectExport(page: Page, label: string, name: string) {
  const trigger = page.getByRole('button', {name: label, exact: true});
  const menu = page.getByRole('menu', {name: label, exact: true});
  const png = menu.getByRole('menuitem', {name: 'Изображение PNG'});
  const pdf = menu.getByRole('menuitem', {name: 'Документ PDF'});
  await expect(trigger).toBeVisible();
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: width === 1440 ? 960 : 844});
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({colorScheme: theme, reducedMotion: 'reduce'});
      await page.evaluate(() => document.fonts.ready);
      await trigger.scrollIntoViewIfNeeded();
      await trigger.focus();
      await page.keyboard.press('ArrowDown');
      await expect(png).toBeFocused();
      await page.keyboard.press('ArrowDown');
      await expect(pdf).toBeFocused();
      const menuBounds = await menu.boundingBox();
      expect(menuBounds && menuBounds.x >= 0 && menuBounds.x + menuBounds.width <= width).toBeTruthy();
      await expect.poll(() => page.evaluate(() => ({
        fits: document.documentElement.scrollWidth <= innerWidth,
        theme: getComputedStyle(document.documentElement).colorScheme,
      }))).toEqual({fits: true, theme});
      await saveEvidenceScreenshot(page, 'analytics-' + name + '-ru-' + width + '-' + theme + '.png', {animations: 'disabled'});
      await page.keyboard.press('Escape');
      await expect(trigger).toBeFocused();
    }
  }
  for (const [item, extension, signature] of [[png, 'png', '89504e470d0a1a0a'], [pdf, 'pdf', '255044462d312e34']] as const) {
    await trigger.click();
    const [download] = await Promise.all([page.waitForEvent('download'), item.click()]);
    expect(download.suggestedFilename().split('.').at(-1)).toBe(extension);
    const path = await download.path();
    expect((await readFile(path!)).subarray(0, 8).toString('hex')).toBe(signature);
    if (process.env.EVIDENCE_DIR) await download.saveAs(join(process.env.EVIDENCE_DIR, 'analytics-' + name + '-export.' + extension));
  }
}

test.use({locale: 'ru-RU'});
test('report and dashboard export menus support PNG/PDF, keyboard and compact layouts', async ({page, baseURL, administrator}) => {
  test.setTimeout(90_000);
  const headers = await signIn(page.request, administrator, baseURL!);
  const saved = await page.request.patch('/api/profile', {headers, data: {name: administrator.name, language: 'ru', theme: 'system'}});
  expect(saved.status(), await saved.text()).toBe(200);
  const key = projectKey('PORT');
  const created = await page.request.post('/api/projects', {headers, data: {key, name: 'Портовая логистика'}});
  expect(created.status(), await created.text()).toBe(201);
  const {id} = await created.json() as {id: string};
  const issue = await page.request.post('/api/projects/' + id + '/issues', {
    headers, data: {title: 'Сверить накладные последней партии'},
  });
  expect(issue.status(), await issue.text()).toBe(201);
  const dashboard = await page.request.post('/api/dashboards', {headers, data: {
    name: 'Дежурная смена · отгрузки', widgets: [
      {id: randomUUID(), kind: 'results', source: {kind: 'tql', q: 'project = ' + key}, column: 0, fields: ['key', 'title', 'status']},
      {id: randomUUID(), kind: 'distribution', source: {kind: 'tql', q: 'project = ' + key}, column: 1, field: 'status', chart: 'bar'},
    ], columns: 2,
  }});
  expect(dashboard.status(), await dashboard.text()).toBe(201);
  const {id: dashboardId} = await dashboard.json() as {id: string};
  await page.goto('/dashboards/' + dashboardId);
  await expect(page.getByRole('heading', {name: 'Дежурная смена · отгрузки'})).toBeVisible();
  await inspectExport(page, 'Экспорт дашборда', 'dashboard');

  await page.goto('/projects/' + id + '/reports?kind=distribution&field=status');
  await expect(page.getByRole('heading', {name: 'Распределение по полю'})).toBeVisible();
  await inspectExport(page, 'Экспорт отчёта', 'report');

  await page.goto('/projects/' + id + '/reports?kind=timeTracking');
  await inspectExport(page, 'Экспорт отчёта', 'worklog');
  const english = await page.request.patch('/api/profile', {headers, data: {name: administrator.name, language: 'en', theme: 'system'}});
  expect(english.status(), await english.text()).toBe(200);
  await page.reload();
  await page.getByRole('button', {name: 'Export report', exact: true}).click();
  await expect(page.getByRole('menuitem', {name: 'PNG image'})).toBeVisible();
  await expect(page.getByRole('menuitem', {name: 'PDF document'})).toBeVisible();
});
