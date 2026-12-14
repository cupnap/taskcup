import {saveEvidenceScreenshot} from './screenshots';
import type {APIResponse, Page} from '@playwright/test';
import type {Board, Issue, IssueOptions, Project} from '../packages/shared/src';
import {expect, projectKey, signIn, test, uniqueEmail} from './fixtures';
import {captureScreen} from './screen-audit';

async function created<T>(response: APIResponse): Promise<T> {
  const body = await response.text();
  expect(response.status(), body).toBe(201);
  return JSON.parse(body) as T;
}

async function capture(page: Page, surface: string, columnId?: string) {
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: width === 390 ? 844 : 960});
    if (width === 390 && columnId) await page.getByLabel('Колонка доски', {exact:true}).selectOption(columnId);
    if (width === 390 && surface !== 'table') await page.locator('.views-inline-form').scrollIntoViewIfNeeded();
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({colorScheme});
      await saveEvidenceScreenshot(page, `list-${surface}-ru-${width}-${colorScheme}.png`, {animations:'disabled'});
    }
  }
  await page.setViewportSize({width: 1440, height: 960});
  await page.emulateMedia({colorScheme:'light'});
}

test('a stale inline edit reports the conflict and reloads the winning value', async ({page, browser, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const project = await created<Project>(await page.request.post('/api/projects', {
    headers, data: {key: projectKey('EDIT'), name: 'Инвентаризация терминала'},
  }));
  const base = '/projects/' + project.id;
  const issue = await created<Issue>(await page.request.post('/api' + base + '/issues', {
    headers, data: {title: 'Проверить паспорта датчиков'},
  }));
  const member = {name: 'Пример Читателя', email: uniqueEmail('editor'), password: 'Пароль-проверки-2027'};
  const invite = await created<{url: string; userId: string}>(await page.request.post('/api/invites', {
    headers, data: {name: member.name, email: member.email},
  }));
  const context = await browser.newContext({baseURL});
  try {
    const accepted = await context.request.post('/api/invites/accept', {
      headers, data: {token: new URL(invite.url).searchParams.get('token'), password: member.password},
    });
    expect(accepted.status()).toBe(204);
    await created(await page.request.post('/api' + base + '/members', {
      headers, data: {userId: invite.userId, role: 'member'},
    }));
    await signIn(context.request, member, baseURL!);
    const other = await context.newPage();
    await Promise.all([page.goto(base + '/issues'), other.goto(base + '/issues')]);
    const edit = (surface: Page) => surface.getByRole('button', {name: 'Изменить «Название» в ' + issue.key});
    await Promise.all([edit(page).press('Enter'), edit(other).press('Enter')]);
    const field = (surface: Page) => surface.getByRole('row').filter({hasText: issue.key}).getByRole('textbox', {name: 'Название'});
    const winner = 'Паспорта датчиков сверены';
    await Promise.all([field(page).fill(winner), field(other).fill('Датчики требуют повторной проверки')]);
    await field(page).press('Enter');
    await expect(page.getByRole('button', {name: winner})).toBeVisible();
    const stale = other.waitForResponse(response => response.request().method() === 'PATCH' &&
      new URL(response.url()).pathname.endsWith('/' + issue.key));
    await field(other).press('Enter');
    expect((await stale).status()).toBe(409);
    const conflict = other.getByRole('alert').filter({hasText: 'Задача изменилась. Проверьте текущие значения и повторите правку.'});
    await expect(conflict).toBeVisible();
    await expect(other.getByRole('button', {name: winner})).toBeVisible();
    await expect(edit(other)).toBeFocused();
    await captureScreen(other, 'list-views', 'stale-inline-edit', undefined, async () => {
      await conflict.scrollIntoViewIfNeeded();
      await expect(conflict).toBeInViewport();
    });
    await edit(other).press('Enter');
    await expect(field(other)).toHaveValue(winner);
  } finally {
    await context.close();
  }
});

test('creates work in the list, board and backlog and edits grouped and nested rows by keyboard', async ({page, baseURL, administrator}) => {
  test.slow();
  const {request} = page;
  const headers = await signIn(request, administrator, baseURL!);
  const project = await created<Project>(await request.post('/api/projects', {
    headers, data: {key: projectKey('VIEW'), name: 'Техническое обслуживание склада'},
  }));
  const base = '/projects/' + project.id;
  const options = await request.get('/api' + base + '/issue-options').then(async response => await response.json() as IssueOptions);
  const parent = await created<Issue>(await request.post('/api' + base + '/issues', {
    headers, data: {title: 'Контрольные испытания датчиков'},
  }));
  const child = await created<Issue>(await request.post('/api' + base + '/issues', {
    headers, data: {title: 'Измерить давление в камере', parentId: parent.id, typeId: options.types.find(type => type.subtask)!.id},
  }));

  await page.goto(base + '/issues');
  const add = page.getByRole('button', {name: 'Добавить задачу строкой'});
  await expect(add).toBeVisible();
  await add.click();
  const summary = page.getByRole('textbox', {name: 'Название задачи'});
  await summary.fill('Зарегистрировать поверку приборов');
  await summary.press('Enter');
  await expect(page.getByRole('button', {name: 'Зарегистрировать поверку приборов'})).toBeVisible();

  const hierarchy = page.getByRole('checkbox', {name: 'Иерархия'});
  await hierarchy.press('Space');
  await expect(hierarchy).toBeChecked();
  await expect(page.getByRole('button', {name: child.title})).toHaveCount(0);
  await page.getByRole('button', {name: 'Дочерние задачи ' + parent.key}).press('Enter');
  const row = page.getByRole('row').filter({hasText: child.key});
  await expect(row.getByRole('button', {name: child.title})).toBeVisible();
  await row.getByRole('button', {name: 'Изменить «Название» в ' + child.key}).press('Enter');
  const title = row.getByRole('textbox', {name: 'Название'});
  await title.fill('Проверить и записать давление в камере');
  await title.press('Enter');
  await expect(row.getByRole('button', {name: 'Проверить и записать давление в камере'})).toBeVisible();
  await page.getByRole('combobox', {name: 'Группировка'}).selectOption('status');
  await expect(page.locator('.list-group-heading').first()).toBeVisible();
  const groupedParent = page.getByRole('button', {name: 'Дочерние задачи ' + parent.key});
  if (await groupedParent.getAttribute('aria-expanded') === 'false') await groupedParent.press('Enter');
  await expect(page.getByRole('button', {name: 'Проверить и записать давление в камере'})).toBeVisible();
  await capture(page, 'table');
  await page.getByRole('combobox', {name: 'Группировка'}).selectOption('');
  await hierarchy.press('Space');
  await expect(hierarchy).not.toBeChecked();
  await page.getByRole('button', {name: 'Порядок задач'}).click();
  await expect(page.locator('.issue-table tbody .issue-number').first()).toHaveText(parent.key);
  await page.getByRole('button', {name: 'Ниже ' + parent.key}).press('Enter');
  await expect(page.locator('.issue-table tbody .issue-number').first()).toHaveText(child.key);

  const kanban = await created<Board>(await request.post('/api' + base + '/boards', {
    headers, data: {name: 'Ремонтные работы', kind: 'kanban'},
  }));
  await page.goto(base + '/boards?board=' + kanban.id);
  const column = page.getByRole('group', {name: kanban.columns[1]!.name, exact: true}).first();
  await column.getByRole('button', {name: 'Добавить задачу строкой'}).click();
  await column.getByRole('textbox', {name: 'Название задачи'}).fill('Проверить калибровку реле');
  await column.getByRole('textbox', {name: 'Название задачи'}).press('Enter');
  await expect(column.getByText('Проверить калибровку реле')).toBeVisible();
  await capture(page, 'board', kanban.columns[1]!.id);

  const scrum = await created<Board>(await request.post('/api' + base + '/boards', {
    headers, data: {name: 'Еженедельный осмотр', kind: 'scrum'},
  }));
  await page.goto(base + '/boards?board=' + scrum.id + '&view=backlog');
  const backlog = page.getByRole('region', {name: 'Бэклог', exact: true}).last();
  await backlog.getByRole('button', {name: 'Добавить задачу строкой'}).click();
  await backlog.getByRole('textbox', {name: 'Название задачи'}).fill('Согласовать регламент осмотра');
  await backlog.getByRole('textbox', {name: 'Название задачи'}).press('Enter');
  await expect(backlog.getByText('Согласовать регламент осмотра')).toBeVisible();
  await capture(page, 'backlog');
});
