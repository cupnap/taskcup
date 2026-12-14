import {saveEvidenceScreenshot} from './screenshots';
import type {APIResponse} from '@playwright/test';
import type {Board, BoardIssue, Issue, Page, Project, Sprint} from '../packages/shared/src';
import {expect, projectEvents, projectKey, signIn, test} from './fixtures';

async function body<T>(result: APIResponse, status: number) {
  const raw = await result.text();
  expect(result.status(), raw).toBe(status);
  return (raw ? JSON.parse(raw) : undefined) as T;
}

test('a new comment immediately moves and recolors the card on a local query-lane board', async ({page, administrator, baseURL}) => {
  const {request} = page;
  const headers = await signIn(request, administrator, baseURL!);
  await body(await request.patch('/api/profile', {headers, data: {name: administrator.name, language: 'ru', theme: 'system'}}), 200);
  const project = await body<Project>(await request.post('/api/projects', {headers, data: {
    key: projectKey('REV'), name: 'Проверка входящих грузов',
  }}), 201);
  const base = '/api/projects/' + project.id;
  const board = await body<Board>(await request.post(base + '/boards', {headers, data: {
    name: 'Контроль маршрутов', kind: 'kanban',
  }}), 201);
  const path = '/api/boards/' + board.id;
  const q = 'comment ~ "рефрижератор"';
  await body(await request.patch(path, {headers, data: {
    name: board.name, version: board.version, columns: board.columns, swimlanes: 'query',
    presentation: {lanes: [{name: 'Холодовая цепь', q}], colors: {mode: 'query', rules: [
      {q, color: '#ab0101'}, {q: 'watcher = currentUser()', color: '#225599'},
    ]}},
  }}), 200);
  const issue = await body<Issue>(await request.post(base + '/issues', {headers, data: {title: 'Согласовать въезд транспорта'}}), 201);
  const issuePath = '/api/issues/' + issue.key;
  await body(await request.delete(issuePath + '/watchers', {headers}), 200);
  await projectEvents(page, '/boards/' + board.id);
  const card = page.getByRole('article', {name: issue.key});
  await expect(card).toBeVisible();
  await expect(card).not.toHaveAttribute('data-color', 'true');
  const paths: string[] = [];
  page.on('request', req => {
    const url = new URL(req.url());
    if (url.pathname.startsWith(path)) paths.push(url.pathname);
  });
  const comment = await body<{id: string}>(await request.post(issuePath + '/comments', {headers, data: {
    body: 'Рефрижератор прибудет на второй склад к восьми утра.',
  }}), 201);
  const api = await body<Page<BoardIssue>>(await request.get(path + '/cards?laneId=query:0'), 200);
  expect(api.items.find(row => row.id === issue.id)?.color).toBe('#ab0101');
  await expect(card).toHaveAttribute('data-color', 'true', {timeout: 7000});
  const lane = card.locator('xpath=../preceding-sibling::h3[1]');
  await expect(lane).toContainText('Холодовая цепь');
  await expect(card).toHaveCSS('border-left-color', 'rgb(171, 1, 1)');
  await body(await request.delete(issuePath + '/comments/' + comment.id, {headers}), 204);
  await expect(lane).not.toContainText('Холодовая цепь');
  await expect(card).toHaveCSS('border-left-color', 'rgb(34, 85, 153)');
  await body(await request.delete(issuePath + '/watchers', {headers}), 200);
  await expect(card).not.toHaveAttribute('data-color', 'true');
  expect(paths).toContain(path + '/cards/' + issue.id);
  expect(paths).not.toContain(path + '/cards');
});

test('moving a card keeps the fifth already loaded swimlane visible', async ({page, administrator, baseURL}) => {
  const {request} = page;
  const headers = await signIn(request, administrator, baseURL!);
  await body(await request.patch('/api/profile', {headers, data: {name: administrator.name, language: 'ru', theme: 'system'}}), 200);
  const project = await body<Project>(await request.post('/api/projects', {headers, data: {
    key: projectKey('RLM'), name: 'Маршруты снабжения',
  }}), 201);
  const base = '/api/projects/' + project.id;
  const board = await body<Board>(await request.post(base + '/boards', {headers, data: {
    name: 'Входящие грузы', kind: 'kanban',
  }}), 201);
  const path = '/api/boards/' + board.id;
  const configured = await body<Board>(await request.patch(path, {headers, data: {
    name: board.name, version: board.version, columns: board.columns, swimlanes: 'query',
    presentation: {lanes: [1, 2, 3, 4, 5].map(i => ({name: 'Маршрут ' + i, q: 'labels = route' + i}))},
  }}), 200);
  const issue = await body<Issue>(await request.post(base + '/issues', {
    headers, data: {title: 'Взвесить груз перед погрузкой', labels: ['route5']},
  }), 201);
  await projectEvents(page, '/boards/' + board.id);
  const more = page.getByRole('button', {name: 'Показать ещё дорожки'});
  await more.click();
  const lane = page.getByRole('button', {name: /Маршрут 5/});
  const card = page.getByRole('article', {name: issue.key});
  await expect(lane).toBeVisible();
  await expect(card).toBeVisible();
  const target = configured.columns.find(column => !column.statusIds.includes(issue.statusId))!;
  const overview = page.waitForResponse(res => res.url().endsWith(path + '/overview') && res.ok());
  await body(await request.post(path + '/move', {headers, data: {
    version: configured.version, issueIds: [issue.id], columnId: target.id,
  }}), 200);
  await overview;
  await expect(card).toBeVisible();
  await expect(lane).toBeVisible();
});

test('the backlog offers commitment insights while planning the first sprint', async ({page, administrator, baseURL}) => {
  const {request} = page;
  const headers = await signIn(request, administrator, baseURL!);
  await body(await request.patch('/api/profile', {headers, data: {name: administrator.name, language: 'ru', theme: 'system'}}), 200);
  const project = await body<Project>(await request.post('/api/projects', {headers, data: {
    key: projectKey('PLAN'), name: 'Планирование обслуживания склада',
  }}), 201);
  const base = '/api/projects/' + project.id;
  const board = await body<Board>(await request.post(base + '/boards', {headers, data: {
    name: 'Приёмка поставок', kind: 'scrum',
  }}), 201);
  const path = '/api/boards/' + board.id;
  const date = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
  const sprint = await body<Sprint>(await request.post(path + '/sprints', {headers, data: {
    name: 'Сверка счетов за месяц', startDate: date(-1), endDate: date(13),
  }}), 201);
  const issue = await body<Issue>(await request.post(base + '/issues', {headers, data: {
    title: 'Проверить счета поставщиков', extensions: {storyPoints: 8},
  }}), 201);
  await body(await request.post(path + '/move', {headers, data: {version: board.version, issueIds: [issue.id], sprintId: sprint.id}}), 200);
  await page.goto('/projects/' + project.id + '/boards?view=backlog&board=' + board.id);
  await expect(page.getByText(sprint.name, {exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'Аналитика спринта'}).click();
  const panel = page.locator('.sprint-insights-panel');
  await expect(panel.locator('.sprint-insights-metrics dd').first()).toHaveText('8', {timeout: 5000});
  await expect(panel.getByText('Нет завершённых спринтов для сравнения.')).toBeVisible();
  const next = await body<Sprint>(await request.post(path + '/sprints', {headers, data: {
    name: 'Разбор расхождений', startDate: date(14), endDate: date(27),
  }}), 201);
  const picker = panel.getByRole('combobox', {name: 'Спринт', exact: true});
  await picker.selectOption(next.id);
  await expect(panel.locator('.sprint-insights-metrics dd').first()).toHaveText('0');
  await picker.selectOption(sprint.id);
  await expect(panel.locator('.sprint-insights-metrics dd').first()).toHaveText('8');
  await body(await request.post(path + '/sprints/' + sprint.id + '/start', {headers}), 200);
  const done = board.statuses.find(status => status.category === 'done')!;
  await body(await request.patch('/api/issues/' + issue.key, {headers, data: {statusId: done.id}}), 200);
  await body(await request.post(path + '/sprints/' + sprint.id + '/complete', {
    headers, data: {nextSprintId: null},
  }), 200);
  await expect(picker).toHaveValue(next.id);
  const target = panel.getByText('Целевой диапазон', {exact: true}).locator('xpath=following-sibling::dd');
  await expect(target).toHaveText('8–8');
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: width === 390 ? 844 : 1000});
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({colorScheme: theme, reducedMotion: 'reduce'});
      await picker.scrollIntoViewIfNeeded();
      expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe(theme);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
      await saveEvidenceScreenshot(page, `fix-planning-ru-${width}-${theme}.png`, {animations: 'disabled'});
    }
  }
});

test('Shift selects the entire adjacent range of board cards for a bulk move', async ({page, administrator, baseURL}) => {
  const {request} = page;
  const headers = await signIn(request, administrator, baseURL!);
  const project = await body<Project>(await request.post('/api/projects', {headers, data: {
    key: projectKey('BULK'), name: 'Перенос партии',
  }}), 201);
  const base = '/api/projects/' + project.id;
  const board = await body<Board>(await request.post(base + '/boards', {headers, data: {
    name: 'Очередь сверки', kind: 'kanban',
  }}), 201);
  for (const title of ['Разобрать накладные', 'Проверить реестр', 'Уточнить реквизиты']) {
    await body(await request.post(base + '/issues', {headers, data: {title}}), 201);
  }
  await page.goto('/boards/' + board.id);
  const selection = page.locator('.board-card input[type=checkbox]');
  await expect(selection).toHaveCount(3);
  await selection.nth(0).click();
  await selection.nth(2).click({modifiers: ['Shift']});
  await expect(selection.nth(1)).toBeChecked({timeout: 5000});
  await expect(page.locator('.board-card input:checked')).toHaveCount(3);
});

test('Shift selects the entire adjacent range of backlog cards', async ({page, administrator, baseURL}) => {
  const {request} = page;
  const headers = await signIn(request, administrator, baseURL!);
  const project = await body<Project>(await request.post('/api/projects', {headers, data: {
    key: projectKey('RANGE'), name: 'Бэклог сверки поставок',
  }}), 201);
  const base = '/api/projects/' + project.id;
  const board = await body<Board>(await request.post(base + '/boards', {headers, data: {
    name: 'План сверки', kind: 'scrum',
  }}), 201);
  for (const title of ['Разобрать накладные', 'Проверить реестр', 'Уточнить реквизиты']) {
    await body(await request.post(base + '/issues', {headers, data: {title}}), 201);
  }
  await page.goto('/projects/' + project.id + '/boards?view=backlog&board=' + board.id);
  const selection = page.locator('.backlog-checkbox');
  await expect(selection).toHaveCount(3);
  await selection.nth(2).click();
  await selection.nth(0).click({modifiers: ['Shift']});
  await expect(selection.nth(1)).toBeChecked({timeout: 5000});
  await expect(page.locator('.backlog-checkbox:checked')).toHaveCount(3);
});
