import type {APIResponse} from '@playwright/test';
import {readFile} from 'node:fs/promises';
import type {ExportSettings, Issue, Project} from '../packages/shared/src';
import {expect, projectEvents, projectKey, signIn, test} from './fixtures';
import {captureScreen} from './screen-audit';

test.use({actionTimeout: 10_000});

const title = 'Сверить складскую накладную';
const description = 'Проверить количество мест и номер пломбы перед отправкой.';

async function content<T>(response: APIResponse, status: number) {
  const body = await response.text();
  expect(response.status(), body).toBe(status);
  return JSON.parse(body) as T;
}

test('export formats preserve the search and selected columns, show download errors and open printable details', async ({
  page, baseURL, administrator,
}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const project = await content<Project>(await page.request.post('/api/projects', {
    headers, data: {key: projectKey('EXP'), name: 'Приёмка на складе'},
  }), 201);
  const issue = await content<Issue>(await page.request.post('/api/projects/' + project.id + '/issues', {
    headers, data: {title, description},
  }), 201);
  const q = 'project = ' + project.key + ' ORDER BY key DESC';
  const events = await projectEvents(page, '/search?' + new URLSearchParams({q, columns: 'key,title'}));
  await expect(page.getByRole('link', {name: title, exact: true})).toBeVisible();
  const formats = page.getByRole('button', {name: 'Форматы экспорта'});
  await expect(formats).toBeVisible({timeout: 5_000});
  const menu = page.getByRole('menu', {name: 'Форматы экспорта'});
  const all = menu.getByRole('menuitem', {name: 'CSV — все поля', exact: true});
  await formats.focus();
  await page.keyboard.press('ArrowDown');
  await expect(all).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(formats).toBeFocused();
  await expect(menu).toBeHidden();
  await captureScreen(page, 'issue-export', 'search-menu', ['light', 'dark'], async () => {
    if (!await menu.isVisible()) await formats.click();
    const box = (await menu.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    const printBox = (await menu.getByRole('menuitem', {name: 'Распечатать задачи с подробностями'}).boundingBox())!;
    expect(printBox.y + printBox.height).toBeLessThanOrEqual(box.y + box.height);
  });
  await expect(all).toBeVisible();
  const [result, download] = await Promise.all([
    page.waitForResponse(response => response.url().includes('/api/query/export?') &&
      new URL(response.url()).searchParams.get('fields') === 'all', {timeout: 10_000}),
    page.waitForEvent('download', {timeout: 10_000}),
    all.click(),
  ]);
  expect(result.status()).toBe(200);
  expect(new URL(result.url()).searchParams.get('q')).toBe(q);
  expect(new URL(result.url()).searchParams.get('columns')).toBe('key,title');
  expect(download.suggestedFilename()).toMatch(/\.csv$/u);
  expect(await readFile(await download.path(), 'utf8')).toContain(description);
  for (const [label, screen, details] of [
    ['Распечатать список', 'print-list', false],
    ['Распечатать задачи с подробностями', 'print-details', true],
  ] as const) {
    await formats.click();
    const [print] = await Promise.all([
      page.waitForEvent('popup', {timeout: 10_000}),
      menu.getByRole('menuitem', {name: label, exact: true}).click(),
    ]);
    try {
      await expect(print.getByRole('heading', {name: 'Экспорт задач', exact: true})).toBeVisible();
      await expect(print.getByText(title, {exact: !details})).toBeVisible();
      if (details) await expect(print.getByText(description, {exact: true})).toBeVisible();
      else await expect(print.getByRole('table').getByRole('columnheader')).toHaveCount(2);
      await captureScreen(print, 'issue-export', screen);
    } finally {
      await print.close();
    }
  }

  for (const [label, format] of [['Список задач в PDF', 'pdf'], ['Задачи с подробностями в PDF', 'pdf-details']]) {
    await formats.click();
    const pdfItem = menu.getByRole('menuitem', {name: label, exact: true});
    if (format === 'pdf') {
      await expect(pdfItem).toBeVisible();
      const refreshed = (path: string) => page.waitForResponse(response => {
        const url = new URL(response.url());
        return response.ok() && response.request().method() === 'GET' && url.pathname === path && url.searchParams.get('q') === q;
      });
      await Promise.all([
        refreshed('/api/query/search'),
        refreshed('/api/query/export-policy'),
        page.request.patch('/api/issues/' + issue.key, {headers, data: {labels: ['приёмка']}}).then(response => content<Issue>(response, 200)),
        events.delivered('issue.updated', [issue.id]),
      ]);
      await expect(pdfItem).toBeVisible();
    }
    const [pdfResponse, pdf] = await Promise.all([
      page.waitForResponse(result => result.url().includes('/api/query/export?') &&
        new URL(result.url()).searchParams.get('format') === format),
      page.waitForEvent('download', {timeout: 10_000}),
      pdfItem.click(),
    ]);
    expect(pdfResponse.headers()['content-type']).toBe('application/pdf');
    expect(pdf.suggestedFilename()).toBe('issues.pdf');
    expect((await readFile(await pdf.path())).subarray(0, 5).toString()).toBe('%PDF-');
  }

  await page.route('**/api/query/export?**', route => route.fulfill({
    status: 422, json: {error: {code: 'TQL_EXPORT_LIMIT', message: 'Лимит экспорта превышен',
      details: {backgroundAvailable: false}}},
  }));
  await page.getByRole('link', {name: 'Скачать CSV'}).click();
  await expect(page.getByRole('alert')).toContainText('Лимит экспорта');
  await expect(page.getByRole('button', {name: 'Выгрузить в фоне'})).toHaveCount(0);

  await page.goto('/browse/' + issue.key);
  await expect(page.getByRole('heading', {name: title})).toBeVisible();
  const show = page.getByRole('button', {name: 'Экспорт задачи'});
  const issueMenu = page.getByRole('menu', {name: 'Экспорт задачи'});
  await captureScreen(page, 'issue-export', 'issue-menu', ['light', 'dark'], async () => {
    if (!await issueMenu.isVisible()) await show.click();
    await expect(issueMenu.getByRole('menuitem')).toHaveCount(4);
    await expect(issueMenu.getByRole('menuitem', {name: 'Карточка задачи в PDF'})).toBeVisible();
  });
  const [print] = await Promise.all([
    page.waitForEvent('popup', {timeout: 10_000}),
    issueMenu.getByRole('menuitem', {name: 'Версия для печати'}).click(),
  ]);
  try {
    await expect(print.getByRole('heading', {name: issue.key + ' · ' + title})).toBeVisible();
    await expect(print.getByText(description, {exact: true})).toBeVisible();
    await captureScreen(print, 'issue-export', 'print-issue');
  } finally {
    await print.close();
  }
  await show.click();
  const [pdf] = await Promise.all([
    page.waitForEvent('download', {timeout: 10_000}),
    issueMenu.getByRole('menuitem', {name: 'Карточка задачи в PDF'}).click(),
  ]);
  expect(pdf.suggestedFilename()).toBe(issue.key + '.pdf');
  expect((await readFile(await pdf.path())).subarray(0, 5).toString()).toBe('%PDF-');
});

test('administration edits export row and storage limits and reloads after a competing save', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const endpoint = '/api/admin/export';
  const settings = () => page.request.get(endpoint).then(result => content<ExportSettings>(result, 200));
  const original = await settings();
  const changed = original.maxRows === 49_999 ? 49_998 : 49_999;
  const write = async (limits: Pick<ExportSettings, 'maxRows' | 'maxFilesPerOwner' | 'maxBytesPerOwner'>) =>
    content<ExportSettings>(await page.request.patch(endpoint, {
    headers, data: {...limits, version: (await settings()).version},
  }), 200);

  await page.goto('/admin/settings');
  const link = page.getByRole('link', {name: 'Экспорт задач', exact: true});
  await expect(link).toBeVisible({timeout: 5_000});
  await link.click();
  const save = page.getByRole('button', {name: 'Сохранить изменения', exact: true});
  const limit = page.getByRole('spinbutton', {name: 'Максимум задач в выгрузке'});
  const files = page.getByRole('spinbutton', {name: 'Максимум готовых файлов на пользователя'});
  const bytes = page.getByRole('spinbutton', {name: 'Объём файлов на пользователя, байт'});
  await expect(limit).toHaveValue(String(original.maxRows));
  await expect(files).toHaveValue(String(original.maxFilesPerOwner));
  await expect(bytes).toHaveValue(String(original.maxBytesPerOwner));
  await captureScreen(page, 'review-web', 'export-settings');
  try {
    await write({maxRows: changed, maxFilesPerOwner: 6, maxBytesPerOwner: 1_073_741_824});
    await limit.fill('49997');
    await save.press('Enter');
    await expect(page.getByRole('alert')).toContainText('Настройки экспорта изменились');
    await page.getByRole('button', {name: 'Загрузить текущие настройки'}).click();
    await expect(limit).toHaveValue(String(changed));
    await expect(limit).toBeFocused();
    await expect(files).toHaveValue('6');
    await expect(bytes).toHaveValue('1073741824');
    await limit.fill('49996');
    await files.fill('0');
    await expect(save).toBeDisabled();
    await files.fill('7');
    await bytes.fill('536870912');
    await save.click();
    await expect(page.getByRole('status').filter({hasText: 'Изменения сохранены'})).toBeVisible();
    expect(await settings()).toMatchObject({maxRows: 49_996, maxFilesPerOwner: 7, maxBytesPerOwner: 536_870_912});
    const profile = await page.request.patch('/api/profile', {
      headers, data: {name: administrator.name, language: 'en', theme: 'system'},
    });
    expect(profile.ok(), await profile.text()).toBeTruthy();
    await page.reload();
    await expect(page.getByRole('spinbutton', {name: 'Maximum issues per export'})).toHaveValue('49996');
    await expect(page.getByRole('spinbutton', {name: 'Maximum ready files per user'})).toHaveValue('7');
    await expect(page.getByRole('spinbutton', {name: 'File storage per user, bytes'})).toHaveValue('536870912');
    await captureScreen(page, 'review-web', 'export-settings', ['light', 'dark'], undefined, 'en');
  } finally {
    const {maxRows, maxFilesPerOwner, maxBytesPerOwner} = original;
    await write({maxRows, maxFilesPerOwner, maxBytesPerOwner});
  }
});
