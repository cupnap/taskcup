import {saveEvidenceScreenshot} from './screenshots';
import { type APIResponse, type Page } from '@playwright/test';
import { join } from 'node:path';
import type { Board, CustomFieldDefinition, Issue, Project, Sprint, Page as ResultPage } from '../packages/shared/src';
import { expect, projectKey, signIn, test, type Account } from './fixtures';

const title = 'Проверить накладную на погрузку';
const fieldName = 'Акт приёмки';
const filterName = 'Задачи по приёмке';
async function payload<T>(res: APIResponse, status: number): Promise<T> {
  const text = await res.text();
  expect(res.status(), text).toBe(status);
  return JSON.parse(text) as T;
}
async function prepare(page: Page, baseURL: string, administrator: Account, key: string) {
  const {request} = page;
  const headers = await signIn(request, administrator, baseURL);
  const project = await payload<Project>(await request.post('/api/projects', {
    headers, data: {key: projectKey(key), name: 'Приёмка и погрузка'},
  }), 201);
  const path = '/projects/' + project.id;
  return {headers, request, project, path};
}

async function capture(page: Page, name: string) {
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: width === 390 ? 844 : 960});
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({colorScheme, reducedMotion: 'reduce'});
      await page.evaluate(() => document.fonts.ready);
      await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
      await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe(colorScheme);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await saveEvidenceScreenshot(page, join('search-polish', name + '-ru-' + width + '-' + colorScheme + '.png'), {
        animations: 'disabled', fullPage: true
      });
    }
  }
  await page.setViewportSize({width: 1440, height: 960});
  await page.emulateMedia({colorScheme: 'light'});
}

test('issue search applies column sorting to TQL and restores saved columns in CSV order', async ({page, baseURL, administrator}) => {
  const {path, project, headers, request} = await prepare(page, baseURL!, administrator, 'COL');
  const field = await payload<CustomFieldDefinition>(await request.post('/api' + path + '/custom-fields', {
    headers, data: {name: fieldName, kind: 'text'},
  }), 201);
  const duplicate = await payload<Project>(await request.post('/api/projects', {
    headers, data: {key: projectKey('COLALT'), name: 'Приёмка на другой площадке'},
  }), 201);
  await payload<CustomFieldDefinition>(await request.post('/api/projects/' + duplicate.id + '/custom-fields', {
    headers, data: {name: fieldName, kind: 'text'},
  }), 201);
  const custom = 'cf[' + field.id + ']';
  const fieldLabel = fieldName + ' · ' + project.key;
  await payload<Issue>(await request.post('/api' + path + '/issues', {
    headers, data: {title, dueDate: '2027-04-23', extensions: {customFields: {[field.id]: 'Подписан мастером'}}},
  }), 201);
  await payload<Issue>(await request.post('/api' + path + '/issues', {
    headers, data: {title: 'Архив накладных за апрель'},
  }), 201);
  await page.goto('/search?' + new URLSearchParams({q: 'project = ' + project.key}));
  const table = page.getByRole('table');
  await expect(table.getByText(title)).toBeVisible();
  await table.getByRole('columnheader', {name: 'Заголовок'}).getByRole('button').click({timeout: 3000});
  await expect(page.getByLabel('Запрос TQL')).toHaveValue('project = ' + project.key + ' ORDER BY summary ASC');
  await expect(table.locator('tbody tr').first()).toContainText('Архив накладных');
  await table.getByRole('columnheader', {name: 'Заголовок'}).getByRole('button').click();
  await expect(page.getByLabel('Запрос TQL')).toHaveValue('project = ' + project.key + ' ORDER BY summary DESC');
  await expect(table.locator('tbody tr').first()).toContainText(title);
  const columns = page.getByRole('button', {name: 'Колонки', exact: true});
  await columns.click();
  const panel = page.getByRole('group', {name: 'Колонки результатов'});
  await panel.getByRole('checkbox', {name: 'Ключ'}).uncheck();
  await expect(panel.getByRole('checkbox', {name: fieldName + ' · ' + duplicate.key, exact: true})).toBeVisible();
  for (const name of ['Статус', 'Исполнитель', 'Срок', fieldLabel]) {
    await panel.getByRole('checkbox', {name, exact: true}).check();
  }
  await expect(table.getByText('Подписан мастером')).toBeVisible();
  await capture(page, 'search-columns');
  await columns.click();
  await table.getByRole('columnheader', {name: fieldLabel}).getByRole('button').click();
  await expect(page.getByLabel('Запрос TQL')).toHaveValue('project = ' + project.key + ' ORDER BY "Акт приёмки" ASC');
  await expect(table.getByRole('columnheader', {name: fieldLabel})).toHaveAttribute('aria-sort', 'ascending');
  await page.getByRole('button', {name: 'Сохранить фильтр', exact: true}).click();
  const dialog = page.getByRole('dialog', {name: 'Сохранить фильтр'});
  await dialog.getByLabel('Название фильтра').fill(filterName);
  await capture(page, 'save-filter');
  await dialog.getByRole('button', {name: 'Сохранить', exact: true}).click();
  await expect(page.getByRole('heading', {name: filterName})).toBeVisible();
  await page.reload();
  await expect(table.getByRole('columnheader')).toHaveText(['', 'Заголовок', 'Статус', 'Исполнитель', 'Срок', fieldLabel]);
  await expect(table.locator('tbody tr').first()).toContainText('Подписан мастером');
  const csvPath = await page.getByRole('link', {name: 'Скачать CSV'}).getAttribute('href');
  const csv = await request.get(csvPath!);
  expect(csv.ok()).toBeTruthy();
  expect((await csv.text()).split('\r\n')[0]).toBe('\uFEFFНазвание,Статус,Исполнитель,Срок,' + fieldName);
  await capture(page, 'saved-search-results');

  const selectedColumns = 'title,' + custom;
  await page.goto('/search?' + new URLSearchParams({
    q: 'project = ' + project.key + ' ORDER BY ' + custom + ' DESC',
    columns: selectedColumns, project: project.id, mode: 'simple',
  }));
  await expect(table.getByText('Подписан мастером')).toBeVisible();
  await page.getByRole('button', {name: 'TQL', exact: true}).click();
  const editor = page.getByLabel('Запрос TQL');
  await expect(editor).toHaveValue('project = ' + project.key + ' ORDER BY "Акт приёмки" DESC');
  await expect(table.getByRole('columnheader', {name: fieldLabel})).toHaveAttribute('aria-sort', 'descending');

  await page.goto('/search?' + new URLSearchParams({columns: selectedColumns}));
  await expect(table.getByText('Подписан мастером')).toBeVisible();
  await table.getByRole('columnheader', {name: fieldLabel}).getByRole('button').click();
  await expect(editor).toHaveValue('ORDER BY ' + custom + ' ASC');
});

test('table headings keep Исполнитель on one line at mobile width', async ({page, baseURL, administrator}) => {
  const {path, project, headers, request} = await prepare(page, baseURL!, administrator, 'HDR');
  const field = await payload<CustomFieldDefinition>(await request.post('/api' + path + '/custom-fields', {
    headers, data: {name: 'Акт приёмки грузов поставщика', kind: 'text'},
  }), 201);
  await payload<Issue>(await request.post('/api' + path + '/issues', {
    headers, data: {title, dueDate: '2027-04-23', extensions: {customFields: {[field.id]: 'Подписан мастером'}}},
  }), 201);
  await payload<Issue>(await request.post('/api' + path + '/issues', {
    headers, data: {title: 'Архив накладных за апрель'},
  }), 201);
  await page.setViewportSize({width: 390, height: 844});
  for (const [url, screenshot] of [
    ['/search?' + new URLSearchParams({
      q: 'project = ' + project.key + ' ORDER BY cf[' + field.id + '] ASC',
      columns: 'title,status,assignee,dueDate,cf[' + field.id + ']',
    }), 'search-table-headings'],
    [path + '/issues', 'issue-list'],
  ] as const) {
    await page.goto(url);
    const table = page.getByRole('table');
    await expect(table.getByText(title)).toBeVisible();
    const assignee = table.getByRole('columnheader', {name: 'Исполнитель'});
    const word = await assignee.evaluate((cell) => {
      const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const offset = node.textContent!.indexOf('Исполнитель');
        if (offset === -1) continue;
        const range = document.createRange();
        range.setStart(node, offset);
        range.setEnd(node, offset + 'Исполнитель'.length);
        return {lines: range.getClientRects().length, fits: range.getBoundingClientRect().right <= cell.getBoundingClientRect().right};
      }
    });
    expect(word).toEqual({lines: 1, fits: true});
    await capture(page, screenshot);
    await page.setViewportSize({width: 390, height: 844});
  }
});

for (const kind of ['kanban', 'scrum'] as const) {
  test(kind + ' card search combines with quick filters and clears the visible results', async ({page, baseURL, administrator}) => {
    const {path, headers, request} = await prepare(page, baseURL!, administrator, kind === 'scrum' ? 'SCR' : 'KAN');
    const boardsPath = '/api' + path + '/boards';
    const board = kind === 'scrum'
      ? (await payload<ResultPage<Board>>(await request.get(boardsPath), 200)).items[0]!
      : await payload<Board>(await request.post(boardsPath, {headers, data: {kind, name: 'Разгрузка вагонов'}}), 201);
    const boardPath = '/api/boards/' + board.id;
    const current = await payload<Board>(await request.get(boardPath), 200);
    const updated = await payload<Board>(await request.patch(boardPath, {
      headers, data: {
        name: current.name, columns: current.columns, version: current.version, swimlanes: 'none',
        quickFilters: [{name: 'Акты склада', q: 'labels = "склад"'}],
      },
    }), 200);
    const issues = await Promise.all([
      {title, labels: ['склад']},
      {title: 'Проверить маршрут поставщика', labels: ['склад']},
      {title: 'Сверить накладную по документации'},
    ].map(async data => payload<Issue>(await request.post('/api' + path + '/issues', {headers, data}), 201)));
    if (kind === 'scrum') {
      const sprint = await payload<Sprint>(await request.post(boardPath + '/sprints', {
        headers, data: {name: 'Поставка апреля', startDate: '2027-04-12', endDate: '2027-04-26'},
      }), 201);
      await payload(await request.post(boardPath + '/move', {
        headers, data: {version: updated.version, issueIds: issues.map(({id}) => id), sprintId: sprint.id},
      }), 200);
      await payload(await request.post(boardPath + '/sprints/' + sprint.id + '/start', {
        headers, data: {},
      }), 200);
    }
    await page.goto(path + '/boards?board=' + board.id);
    const cards = page.locator('.board-card');
    await expect(cards).toHaveCount(3);
    const search = page.getByRole('searchbox', {name: 'Поиск по карточкам'});
    await search.fill('НАКЛАДНУЮ', {timeout: 3000});
    await expect(cards).toHaveCount(2);
    await page.getByRole('button', {name: 'Акты склада', exact: true}).click();
    await expect(cards).toHaveCount(1);
    await expect(cards.first()).toContainText(title);
    await capture(page, kind + '-card-search');
    await page.getByRole('button', {name: 'Сбросить', exact: true}).click();
    await expect(search).toHaveValue('');
    await expect(cards).toHaveCount(3);
  });
}
