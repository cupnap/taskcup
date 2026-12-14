import {saveEvidenceScreenshot} from './screenshots';
import type {APIResponse, Locator, Page} from '@playwright/test';
import type {Board, Issue, IssueAttachment, Project} from '../packages/shared/src';
import {expect, projectKey, signIn, test} from './fixtures';

async function body<T>(result: APIResponse, status: number) {
  const text = await result.text();
  expect(result.status(), text).toBe(status);
  return JSON.parse(text) as T;
}

async function capture(page: Page, name: string, target: Locator) {
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: width === 390 ? 844 : 1000});
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({colorScheme: theme, reducedMotion: 'reduce'});
      await expect(target).toBeVisible();
      await target.scrollIntoViewIfNeeded();
      const {x, y, width: extent, height} = (await target.boundingBox())!;
      expect(x).toBeGreaterThanOrEqual(0);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(x + extent).toBeLessThanOrEqual(width + 1);
      expect(y + height).toBeLessThanOrEqual(page.viewportSize()!.height + 1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
      expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe(theme);
      await saveEvidenceScreenshot(page, `${name}-ru-${width}-${theme}.png`, {animations: 'disabled'});
    }
  }
  await page.setViewportSize({width: 1440, height: 1000});
  await page.emulateMedia({colorScheme: 'light', reducedMotion: 'reduce'});
}

test('business card covers, configured detail tabs and independent backlog layout', async ({page, administrator, baseURL}) => {
  await page.setViewportSize({width: 1440, height: 1000});
  const {request} = page;
  const headers = await signIn(request, administrator, baseURL!);
  await body(await request.patch('/api/profile', {headers, data: {name: administrator.name, language: 'ru', theme: 'system'}}), 200);
  const project = await body<Project>(await request.post('/api/projects', {
    headers, data: {key: projectKey('INT'), name: 'Приёмка заказов'},
  }), 201);
  const base = '/api/projects/' + project.id;
  const build = async (name: string, kind: Board['kind']) =>
    body<Board>(await request.post(base + '/boards', {headers, data: {name, kind}}), 201);
  const business = await build('Входящие поставки', 'business');
  const kanban = await build('Очередь комплектации', 'kanban');
  const field = await body<{id: string}>(await request.post(base + '/custom-fields', {
    headers, data: {name: 'Номер накладной', kind: 'text'},
  }), 201);
  const issue = await body<Issue>(await request.post(base + '/issues', {headers, data: {
    title: 'Проверить маркировку и принять груз',
    description: 'Проверьте, что номера пломб совпадают с накладной.',
    labels: ['поставка', 'контроль'],
    extensions: {customFields: {[field.id]: 'СО-349-2026'}},
  }}), 201);
  await body(await request.patch('/api/boards/' + business.id, {headers, data: {
    name: business.name, version: business.version, swimlanes: 'none', columns: business.columns,
    presentation: {
      cardLayout: {board: [field.id, 'labels'], backlog: []}, detail: {fields: ['status', field.id], tabs: ['description', 'attachments']},
    },
  }}), 200);
  await body(await request.patch('/api/boards/' + kanban.id, {headers, data: {
    name: kanban.name, version: kanban.version, swimlanes: 'none',
    columns: kanban.columns.map((column, index) => ({...column, backlog: index === 0})),
    presentation: {cardLayout: {board: ['labels'], backlog: [field.id, 'reporter']}},
  }}), 200);

  await page.goto('/boards/' + business.id);
  const card = page.getByRole('article', {name: issue.key});
  await expect(card.getByText('СО-349-2026')).toBeVisible();
  const trigger = card.getByRole('button', {name: 'Открыть панель задачи ' + issue.key});
  await trigger.focus();
  await trigger.press('Enter');
  const panel = page.getByRole('complementary', {name: issue.title});
  await expect(panel.getByRole('button', {name: 'Закрыть'})).toBeFocused();
  await expect(panel.getByText('Проверьте, что номера пломб совпадают с накладной.')).toBeVisible();
  await expect(panel.getByRole('tab', {name: 'Активность'})).toHaveCount(0);
  await expect(panel.getByRole('tab', {name: 'Описание'})).toHaveAttribute('aria-selected', 'true');
  await panel.getByRole('tab', {name: 'Описание'}).focus();
  await page.keyboard.press('ArrowRight');
  await expect(panel.getByRole('tab', {name: 'Вложения'})).toBeFocused();
  await expect(panel.getByRole('tab', {name: 'Вложения'})).toHaveAttribute('aria-selected', 'true');

  const image = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 360;
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#cbb697';
    context.fillRect(0, 0, 640, 360);
    context.translate(320, 180);
    context.rotate(-0.08);
    context.fillStyle = '#f5eddd';
    context.fillRect(-184, -100, 368, 200);
    context.fillStyle = '#383832';
    context.font = 'bold 28px sans-serif';
    context.fillText('Груз СО-349', -150, -44);
    for (let code = 0; code < 130; code += 4) context.fillRect(-150 + code * 2.3, -16, 2 + code % 3, 70);
    context.font = '18px sans-serif';
    context.fillText('Накладная • Поставка', -150, 80);
    return canvas.toDataURL('image/png').split(',')[1]!;
  });
  const filename = 'Маркировка поступившего груза.png';
  const attachment = await body<IssueAttachment>(await request.post('/api/issues/' + issue.key + '/attachments', {
    headers, multipart: {file: {name: filename, mimeType: 'image/png', buffer: Buffer.from(image, 'base64')}},
  }), 201);
  const chooser = panel.getByLabel('Обложка карточки');
  await expect(chooser.locator('option', {hasText: filename})).toHaveCount(1);
  await chooser.selectOption(attachment.id);
  await panel.getByRole('button', {name: 'Сохранить', exact: true}).click();
  await expect(panel.getByRole('img', {name: filename}).first()).toBeVisible();
  await expect(card.getByRole('img', {name: filename})).toBeVisible();
  await expect.poll(() => card.getByRole('img', {name: filename}).evaluate((node: HTMLImageElement) =>
    node.complete && node.naturalWidth > 0)).toBe(true);
  await panel.getByRole('tab', {name: 'Описание'}).click();
  await capture(page, 'card-panel', panel);
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await capture(page, 'card-cover', card);

  await page.goto('/boards/' + kanban.id + '?view=backlog');
  const backlog = page.locator('.backlog-item').filter({hasText: issue.key});
  await expect(backlog.getByText('СО-349-2026')).toBeVisible();
  await expect(backlog.getByText('Автор', {exact: true})).toBeVisible();
  await expect(backlog.getByText('Метки', {exact: true})).toHaveCount(0);
  await capture(page, 'card-backlog', backlog);
});
