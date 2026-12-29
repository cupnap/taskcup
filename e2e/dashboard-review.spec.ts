import {saveEvidenceScreenshot} from './screenshots';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { APIResponse, Page } from '@playwright/test';
import type { Board, Dashboard, DashboardWidget, Issue, IssueOptions } from '../packages/shared/src';
import { expect, owner, projectKey, signIn, test } from './fixtures';
import {chooseWidget} from './dashboard-widgets';
import { inspect } from './screen-audit';

type Headers = Record<string, string>;
type Language = 'ru' | 'en';
type GadgetSettings<T = DashboardWidget> = T extends DashboardWidget ? Omit<T, 'id' | 'column'> : never;

async function body<T>(pending: Promise<APIResponse>, status: number): Promise<T> {
  const response = await pending;
  const text = await response.text();
  expect(response.status(), text).toBe(status);
  return (text ? JSON.parse(text) : undefined) as T;
}

async function createDashboard(page: Page, headers: Headers, name: string, widgets: DashboardWidget[], columns: 1 | 2 | 3 = 1) {
  return body<Dashboard>(page.request.post('/api/dashboards', { headers, data: { name, widgets, columns } }), 201);
}

async function captureGadgetStates(
  page: Page, headers: Headers, userName: string, url: string, name: string, assertions: (language: Language) => Promise<void>,
) {
  for (const language of ['ru', 'en'] as const) {
    await body(page.request.patch('/api/profile', {headers, data: {name: userName, language, theme: 'system'}}), 200);
    await page.goto(url);
    await assertions(language);
    for (const width of [1440, 390]) for (const theme of ['light', 'dark'] as const) {
      await viewport(page, width, theme, language);
      await saveEvidenceScreenshot(page, join('dashboard-gadget-states', `${name}-${language}-${width}-${theme}.png`), {
        fullPage: true, animations: 'disabled'
      });
    }
  }
}

test('opening a copy with an unavailable gadget only loads dashboard metadata once', async ({page, browser, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  await body(page.request.patch('/api/profile', {headers, data: {name: administrator.name, language: 'ru', theme: 'system'}}), 200);
  const sourceOwner = await browser.newContext({baseURL});
  let original: Dashboard;
  try {
    const sourceHeaders = await signIn(sourceOwner.request, owner, baseURL!);
    const filter = await body<{id: string}>(sourceOwner.request.post('/api/query/filters', {
      headers: sourceHeaders, data: {name: 'Внутренняя ночная приёмка', q: 'created >= -1w', share: {kind: 'private'}},
    }), 201);
    original = await body<Dashboard>(sourceOwner.request.post('/api/dashboards', {
      headers: sourceHeaders, data: {name: 'Сводка приёмки', share: {kind: 'all'}, widgets: [
        {id: randomUUID(), column: 0, kind: 'labels', source: {kind: 'filter', id: filter.id}},
        {id: randomUUID(), column: 0, kind: 'introduction', text: 'График открытого склада'},
      ]},
    }), 201);
  } finally {
    await sourceOwner.close();
  }
  const copy = await body<Dashboard>(page.request.post('/api/dashboards/' + original.id + '/copy', {
    headers, data: {name: 'Моя копия сводки'},
  }), 201);
  expect(copy.widgets.map(({kind}) => kind)).toEqual(['unavailable', 'introduction']);
  const url = '/dashboards/' + copy.id;
  const metadata = ['/api/dashboards', '/api/dashboards/favorites', '/api/dashboards/default', '/api' + url];
  const missing = '/api' + url + '/widgets/' + copy.widgets[0]!.id;
  const observed = new Map([...metadata, missing].map(path => [path, 0]));
  page.on('request', request => {
    const {pathname} = new URL(request.url());
    const count = observed.get(pathname);
    if (count !== undefined && request.method() === 'GET') observed.set(pathname, count + 1);
  });
  await page.goto(url);
  const unavailable = page.getByRole('article', {name: 'Недоступный виджет', exact: true});
  await expect(unavailable.getByRole('alert')).toBeVisible();
  await expect(unavailable.getByRole('button', {name: 'Повторить', exact: true})).toHaveCount(0);
  await expect(page.getByText('График открытого склада', {exact: true})).toBeVisible();
  await page.waitForLoadState('networkidle');
  expect(metadata.map(path => observed.get(path))).toEqual([1, 1, 1, 1]);
  expect(observed.get(missing)).toBe(0);
  await captureGadgetStates(page, headers, administrator.name, url, 'unavailable-copy', async language => {
    const title = language === 'ru' ? 'Недоступный виджет' : 'Unavailable gadget';
    await expect(page.getByRole('article', {name: title, exact: true}).getByRole('alert')).toBeVisible();
    await expect(page.getByText('График открытого склада', {exact: true})).toBeVisible();
  });
});

test('a real dashboard access revocation refreshes the detail and removes the layout', async ({page, browser, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  await body(page.request.patch('/api/profile', {headers, data: {name: administrator.name, language: 'ru', theme: 'system'}}), 200);
  const sourceOwner = await browser.newContext({baseURL});
  try {
    const sourceHeaders = await signIn(sourceOwner.request, owner, baseURL!);
    const gadget = {id: randomUUID(), column: 0, kind: 'introduction', text: 'Только для владельца'} satisfies DashboardWidget;
    const layout = await body<Dashboard>(sourceOwner.request.post('/api/dashboards', {
      headers: sourceHeaders, data: {name: 'Состав ночной смены', share: {kind: 'all'}, widgets: [gadget]},
    }), 201);
    const url = '/dashboards/' + layout.id;
    await page.route('**/api' + url + '/widgets/' + gadget.id, async route => {
      await body(sourceOwner.request.patch('/api' + url, {
        headers: sourceHeaders, data: {version: layout.version, share: {kind: 'private'}},
      }), 200);
      await route.continue();
    }, {times: 1});
    const denied = page.waitForResponse(response => new URL(response.url()).pathname === '/api' + url && response.status() === 404);
    await page.goto(url);
    await denied;
    await expect(page.getByRole('heading', {name: 'Состав ночной смены', exact: true})).toHaveCount(0);
    await expect(page.getByText('Запись не найдена или недоступна.', {exact: true})).toBeVisible();
  } finally {
    await sourceOwner.close();
  }
});

test('favorite filters load counts independently, retry only the failed filter and explain an invalid one', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const gadget = {id: randomUUID(), column: 0, kind: 'favoriteFilters'} satisfies DashboardWidget;
  const dashboard = await createDashboard(page, headers, 'Диспетчерская приёмки', [gadget]);
  const url = '/dashboards/' + dashboard.id;
  const listPath = '**/api' + url + '/widgets/' + gadget.id;
  const rows = [
    {id: randomUUID(), name: 'Очередь приёмки', count: null},
    {id: randomUUID(), name: 'Открытые задачи по всем маршрутам', count: null},
    {id: randomUUID(), name: 'Маршруты с осмотром груза', count: null},
    {id: randomUUID(), name: 'Подборка по удалённому полю', count: null},
  ];
  let lists = 0;
  let recover = false;
  const attempts = [0, 0, 0, 0];
  let resume = () => {};
  const held = new Promise<void>(resolve => {resume = resolve;});
  await page.route(listPath, async route => {
    lists++;
    await route.fulfill({json: {id: gadget.id, rows, projectIds: []}});
  });
  for (const [index, row] of rows.entries()) {
    await page.route(listPath + '/filters/' + row.id + '/count', async route => {
      attempts[index] = (attempts[index] ?? 0) + 1;
      if (index === 2 && !recover) {
        if (attempts[index] === 1) await held;
        return route.fulfill({status: 503, json: {error: {code: 'DASHBOARD_WIDGET_UNAVAILABLE', message: 'Widget could not be loaded'}}});
      }
      if (index === 3) return route.fulfill({status: 400, json: {error: {code: 'TQL_INVALID', message: 'Unknown field'}}});
      return route.fulfill({json: {count: [0, '1000+', 7][index], projectIds: []}});
    });
  }
  const favoriteRow = (language: Language, index: number) => article(page, 'favoriteFilters', language)
    .getByRole('listitem').filter({hasText: rows[index]!.name});
  try {
    await captureGadgetStates(page, headers, administrator.name, url, 'favorite-count-states', async language => {
      await expect(favoriteRow(language, 0).getByText('0', {exact: true})).toBeVisible();
      await expect(favoriteRow(language, 1).getByText(Intl.NumberFormat(language).format(1000) + '+', {exact: true})).toBeVisible();
      const last = favoriteRow(language, 2);
      if (language === 'ru') {
        await expect(last.getByText('Считаем…', {exact: true})).toBeVisible();
        resume();
      }
      await expect(last.getByText(language === 'ru' ? 'Не подсчитано' : 'Not counted', {exact: true})).toBeVisible();
      const invalid = favoriteRow(language, 3);
      await expect(invalid.getByText(language === 'ru' ? 'Запрос фильтра недействителен' : 'Filter query is invalid', {exact: true}))
        .toBeVisible();
      await expect(invalid.getByRole('button')).toHaveCount(0);
    });
  } finally {
    resume();
  }
  const earlier = [...attempts];
  const listLoads = lists;
  const last = favoriteRow('en', 2);
  const link = last.getByRole('link');
  recover = true;
  await last.getByRole('button', {name: 'Retry count for ' + rows[2]!.name}).press('Enter');
  await expect(last.getByText('7', {exact: true})).toBeVisible();
  await expect(link).toBeFocused();
  expect(attempts).toEqual([earlier[0], earlier[1], earlier[2]! + 1, earlier[3]]);
  expect(lists).toBe(listLoads);
});

test('a gadget can be retried after timeouts and capacity errors without blocking its neighbors', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  await body(page.request.patch('/api/profile', {headers, data: {name: administrator.name, language: 'ru', theme: 'system'}}), 200);
  const {id: projectId, key} = await body<{id: string; key: string}>(page.request.post('/api/projects', {
    headers, data: {key: projectKey('SLOW'), name: 'Проверка груза перед отправкой'},
  }), 201);
  await body(page.request.post('/api/projects/' + projectId + '/issues', {
    headers, data: {title: 'Сверить маркировку', labels: ['бирки и пломбы']},
  }), 201);
  const labels = {id: randomUUID(), column: 0, kind: 'labels', source: {kind: 'tql', q: 'project = ' + key}} satisfies DashboardWidget;
  const links = {id: randomUUID(), column: 0, kind: 'quickLinks', links: [{label: 'Найти накладную', href: '/search'}]} satisfies DashboardWidget;
  const dashboard = await createDashboard(page, headers, 'Перед отправкой', [labels, links]);
  const path = '/dashboards/' + dashboard.id;
  let resume = () => {};
  const held = new Promise<void>(resolve => {resume = resolve;});
  let attempts = 0;
  await page.route('**/api' + path + '/widgets/' + labels.id, async route => {
    attempts++;
    if (attempts === 2) return route.fulfill({status: 503, json: {error: {code: 'DASHBOARD_WIDGET_UNAVAILABLE', message: 'Widget could not be loaded'}}});
    if (attempts > 2) return route.continue();
    await held;
    await route.fulfill({status: 422, json: {error: {code: 'TQL_TIMEOUT', message: 'Запрос превысил лимит времени'}}});
  });
  await page.goto(path);
  const pending = page.getByRole('article', {name: 'Задачи по меткам', exact: true});
  const ready = page.getByRole('article', {name: 'Быстрые ссылки', exact: true});
  try {
    await expect(ready.getByRole('link', {name: 'Найти накладную'})).toHaveAttribute('href', '/search');
    await expect(pending.getByRole('status')).toBeVisible();
    await expect(pending.getByRole('link', {name: 'бирки и пломбы'})).toHaveCount(0);
  } finally {
    resume();
  }
  await expect(pending.getByRole('alert')).toBeVisible();
  await expect(ready.getByRole('link', {name: 'Найти накладную'})).toBeVisible();
  await pending.getByRole('button', {name: 'Повторить', exact: true}).press('Enter');
  await expect(pending.getByRole('alert')).toHaveText('Виджет не загружен.');
  await pending.getByRole('button', {name: 'Повторить', exact: true}).press('Enter');
  await expect(pending.getByRole('link', {name: /бирки и пломбы/})).toBeVisible();
  await expect(pending.getByRole('alert')).toHaveCount(0);
  expect(attempts).toBe(3);
});

test('saving stale dashboard settings in a second tab preserves the first tab’s revision', async ({page, context, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  await body(page.request.patch('/api/profile', {headers, data: {name: administrator.name, language: 'ru', theme: 'system'}}), 200);
  const dashboard = await createDashboard(page, headers, 'План приёмки', []);
  const url = '/dashboards/' + dashboard.id;
  const second = await context.newPage();
  for (const tab of [page, second]) {
    await tab.goto(url);
    await tab.getByRole('button', {name: 'Изменить', exact: true}).click();
  }
  await page.getByLabel('Название дашборда', {exact: true}).fill('Новый график приёмки');
  await second.getByLabel('Название дашборда', {exact: true}).fill('Устаревший график приёмки');
  await page.getByRole('button', {name: 'Сохранить изменения', exact: true}).click();
  await expect(page.getByRole('heading', {name: 'Новый график приёмки', exact: true})).toBeVisible();
  const conflict = second.waitForResponse(response => response.url().endsWith('/api' + url) && response.request().method() === 'PATCH');
  await second.getByRole('button', {name: 'Сохранить изменения', exact: true}).click();
  expect((await conflict).status()).toBe(409);
  await second.getByRole('button', {name: 'Загрузить текущую версию', exact: true}).press('Enter');
  await expect(second.getByRole('heading', {name: 'Новый график приёмки', exact: true})).toBeVisible();
});

test('gadget settings save a date field, a favorite count preference and two selected projects', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  await body(page.request.patch('/api/profile', {headers, data: {name: administrator.name, language: 'ru', theme: 'system'}}), 200);
  const projectNames = ['Приёмка · север', 'Приёмка · юг'];
  const projectIds: string[] = [];
  for (const name of projectNames) {
    const {id} = await body<{id: string}>(page.request.post('/api/projects', {headers, data: {name, key: projectKey('SET')}}), 201);
    projectIds.push(id);
  }
  const dateLabel = 'Дата осмотра на складе';
  const field = await body<{id: string}>(page.request.post('/api/projects/' + projectIds[0] + '/custom-fields', {
    headers, data: {name: dateLabel, kind: 'date'},
  }), 201);
  const dashboard = await createDashboard(page, headers, 'Диспетчерская приёмки', []);
  const url = '/dashboards/' + dashboard.id;
  await page.goto(url);
  await page.getByRole('button', {name: 'Изменить', exact: true}).click();
  for (const kind of ['favoriteFilters', 'calendar', 'projects', 'roadMap'] as const) {
    let editor = await chooseWidget(page, headings[kind][0]);
    const placed = kind === 'favoriteFilters' || kind === 'projects';
    if (placed) {
      await expect(editor).toHaveCount(0);
      await article(page, kind, 'ru').getByRole('button', {name: 'Настроить виджет', exact: true}).click();
      editor = page.getByRole('dialog', {name: 'Настроить виджет', exact: true});
    }
    if (kind === 'favoriteFilters') {
      const counts = editor.getByRole('checkbox', {name: 'Показывать количество задач', exact: true});
      await expect(counts).toBeChecked();
      await counts.uncheck();
    } else if (kind === 'calendar') {
      const date = editor.getByRole('combobox', {name: 'Поле даты', exact: true});
      await date.selectOption('updated');
      await date.selectOption({label: dateLabel});
    } else {
      const projects = editor.getByRole('group', {name: 'Список проектов', exact: true});
      for (const name of projectNames) await projects.getByRole('checkbox', {name, exact: true}).check();
    }
    await editor.getByRole('button', {name: placed ? 'Сохранить' : 'Добавить виджет', exact: true}).press('Enter');
    await expect(editor).toHaveCount(0);
  }
  const saved = page.waitForResponse(response => response.url().endsWith('/api' + url) && response.request().method() === 'PATCH');
  await page.getByRole('button', {name: 'Сохранить изменения', exact: true}).press('Enter');
  const response = await saved;
  expect(response.status(), await response.text()).toBe(200);
  const {widgets} = await response.json() as Dashboard;
  expect(widgets).toMatchObject([
    {kind: 'favoriteFilters', showIssueCount: false},
    {kind: 'calendar', dateField: 'cf[' + field.id + ']'},
    {kind: 'projects', projectIds},
    {kind: 'roadMap', projectIds},
  ]);
  const projects = article(page, 'projects', 'ru');
  for (const name of projectNames) await expect(projects.getByRole('link', {name, exact: true})).toBeVisible();
});

const headings = {
  averageAge: ['Средний возраст открытых задач', 'Average open issue age'],
  averageTimeInStatus: ['Среднее время в статусе', 'Average status duration'],
  averageTimesInStatus: ['Среднее число входов в статус', 'Average status entries'],
  bubble: ['Пузырьковая диаграмма задач', 'Issue activity bubbles'],
  daysRemaining: ['До конца спринта', 'Sprint countdown'],
  favoriteFilters: ['Избранные фильтры', 'Starred filters'],
  introduction: ['Приветствие', 'Site welcome'],
  calendar: ['Календарь задач и выпусков', 'Issue and release calendar'],
  inProgress: ['Мои задачи в работе', 'My active issues'],
  labels: ['Задачи по меткам', 'Issues by label'],
  projects: ['Список проектов', 'Project list'],
  quickLinks: ['Быстрые ссылки', 'Dashboard links'],
  recentlyCreated: ['Новые задачи по периодам', 'New issues by period'],
  resolutionTime: ['Время до решения', 'Time to resolve'],
  roadMap: ['План выпусков', 'Scheduled releases'],
  sprintHealth: ['Ход спринта', 'Sprint progress summary'],
  sprintBurndown: ['Оставшаяся работа в спринте', 'Remaining sprint work'],
  timeSince: ['Количество задач по полю даты', 'Issue counts by date field'],
  timeToFirstResponse: ['Время до первого ответа', 'First response times'],
  voted: ['Задачи, за которые я голосовал', 'Issues I voted for'],
  watched: ['Отслеживаемые задачи', 'Issues I follow'],
  spacer: ['Разделитель', 'Spacer'],
  heatMap: ['Тепловая карта задач', 'Issue heatmap'],
  agileWallboard: ['Доска проекта', 'Project board preview'],
  versionReport: ['Прогноз выпуска', 'Release forecast'],
  workloadPie: ['Распределение трудозатрат', 'Workload shares'],
  richText: ['Заметка с форматированием', 'Formatted note'],
} as const;

function article(page: Page, kind: keyof typeof headings, language: Language) {
  return page.getByRole('article', {name: headings[kind][language === 'ru' ? 0 : 1], exact: true});
}

async function viewport(page: Page, width: number, theme: 'light' | 'dark', language: Language) {
  await page.setViewportSize({width, height: width === 390 ? 844 : 960});
  await page.emulateMedia({colorScheme: theme, reducedMotion: 'reduce'});
  await expect.poll(() => page.evaluate(() => ({
    theme: getComputedStyle(document.documentElement).colorScheme,
    overflow: document.documentElement.scrollWidth > window.innerWidth,
    language: document.documentElement.lang,
  }))).toEqual({theme, overflow: false, language});
  await page.evaluate(() => document.fonts.ready);
  const findings = await inspect(page);
  expect(findings.rawKeys).toEqual([]);
  expect(findings.nativeControls).toEqual([]);
}

async function inspectCharts(page: Page, language: Language, columns: number) {
  const wallboard = article(page, 'agileWallboard', language).getByRole('region');
  const columnHeadings = wallboard.getByRole('heading', {level: 3});
  await expect(columnHeadings).toHaveCount(columns);
  for (const text of await columnHeadings.allTextContents()) expect(text).toMatch(/\d+\s*$/);
  expect(await wallboard.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    return [...element.querySelectorAll('section')].every(column => {
      const area = column.getBoundingClientRect();
      return area.left >= bounds.left && area.right <= bounds.right;
    });
  })).toBe(true);

  const bubble = article(page, 'bubble', language);
  for (const axis of ['x', 'y']) {
    const ticks = bubble.locator('.dashboard-bubble-' + axis + '-ticks').locator('span');
    await expect(ticks.first()).toBeVisible();
    await expect.poll(async () => new Set(await ticks.allTextContents()).size).toBeGreaterThanOrEqual(2);
  }
}

test('all dashboard gadgets render in both languages, themes and viewport sizes', async ({page, browser, baseURL, administrator}) => {
  test.setTimeout(240_000);
  const headers = await signIn(page.request, administrator, baseURL!);
  const {id: assigneeId} = await body<{id: string}>(page.request.get('/api/profile'), 200);
  const {id: projectId, key} = await body<{id: string; key: string}>(page.request.post('/api/projects', {
    headers, data: {key: projectKey('VIEW'), name: 'Северный склад · приёмка и экспертиза'},
  }), 201);
  const project = '/api/projects/' + projectId;
  const defaultBoards = await body<{items: Board[]}>(page.request.get(project + '/boards'), 200);
  const boardId = defaultBoards.items.find(board => board.kind === 'scrum')!.id;
  const boardPath = '/api/boards/' + boardId;
  const board = await body<Board>(page.request.get(boardPath), 200);
  const configured = await body<Board>(page.request.patch(boardPath, {
    headers, data: {name: board.name, version: board.version, swimlanes: board.swimlanes, columns: [
      ...board.columns.map(({id, name, statusIds, wipLimit, backlog}) => ({id, name, statusIds, wipLimit, backlog})),
      ...['Сверка накладных', 'Контроль погрузки', 'Проверка получателем'].map(name => ({name, statusIds: [], wipLimit: null, backlog: false})),
    ]},
  }), 200);
  const date = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  const sprint = {name: 'Спринт северной колонны', goal: 'Доставить груз без повреждений', startDate: date(-2), endDate: date(5)};
  const {id: sprintId} = await body<{id: string}>(page.request.post(boardPath + '/sprints', {headers, data: sprint}), 201);
  const {id: versionId} = await body<{id: string}>(page.request.post(project + '/versions', {
    headers, data: {name: 'Зимний выпуск', startDate: date(-7), releaseDate: date(5)},
  }), 201);
  const {statuses} = await body<IssueOptions>(page.request.get(project + '/issue-options'), 200);
  const inProgress = statuses.find(status => status.category === 'in_progress')!;
  const done = statuses.find(status => status.category === 'done')!;
  async function issue(title: string, request = page.request, requestHeaders = headers) {
    return body<Issue>(request.post(project + '/issues', {headers: requestHeaders, data: {
      title, assigneeId, labels: ['северная логистика', 'склад'], dueDate: date(0),
      extensions: {fixVersions: [versionId], originalEstimate: '5h', storyPoints: 5},
    }}), 201);
  }
  const open = await issue('Принять гусеничные тягачи на перевалочной базе');
  const resolved = await issue('Проверить пломбы контейнеров');
  const other = await browser.newContext({baseURL});
  let voted: Issue;
  try {
    const otherHeaders = await signIn(other.request, owner, baseURL!);
    const {id: userId} = await body<{id: string}>(other.request.get('/api/profile'), 200);
    await body(page.request.post(project + '/members', {headers, data: {userId, role: 'member'}}), 201);
    voted = await issue('Согласовать ночную разгрузку', other.request, otherHeaders);
    await body(other.request.post('/api/issues/' + open.key + '/comments', {
      headers: otherHeaders, data: {body: 'Бригада готова к приёмке груза.'},
    }), 201);
  } finally {
    await other.close();
  }
  await body(page.request.post(boardPath + '/move', {
    headers, data: {version: configured.version, issueIds: [open.id, resolved.id, voted.id], sprintId},
  }), 200);
  await body(page.request.post(boardPath + '/sprints/' + sprintId + '/start', {headers, data: sprint}), 200);
  await body(page.request.patch('/api/issues/' + open.key, {headers, data: {statusId: inProgress.id}}), 200);
  await body(page.request.patch('/api/issues/' + resolved.key, {headers, data: {statusId: inProgress.id}}), 200);
  await body(page.request.patch('/api/issues/' + resolved.key, {headers, data: {statusId: done.id}}), 200);
  await body(page.request.put('/api/issues/' + voted.key + '/votes', {headers, data: {}}), 200);
  await body(page.request.put('/api/issues/' + open.key + '/watchers', {headers, data: {}}), 200);

  const source = {kind: 'tql', q: 'project = ' + key} as const;
  const filter = await body<{id: string}>(page.request.post('/api/query/filters', {
    headers, data: {name: 'Приёмка — северный маршрут', q: source.q},
  }), 201);
  await body(page.request.patch('/api/query/filters/' + filter.id, {headers, data: {favorite: true}}), 200);
  const period = {days: 30, interval: 'day'} as const;
  const widgets = [
    {kind: 'introduction', text: 'Добро пожаловать на сводку склада'},
    {kind: 'averageAge', ...period, source},
    {kind: 'averageTimeInStatus', ...period, statusId: inProgress.id, source},
    {kind: 'averageTimesInStatus', ...period, statusId: inProgress.id, source},
    {kind: 'bubble', days: 30, sizeBy: 'participants', source},
    {kind: 'daysRemaining', boardId},
    {kind: 'favoriteFilters', showIssueCount: true},
    {kind: 'calendar', source, dateField: 'created'},
    {kind: 'inProgress', source},
    {kind: 'labels', source},
    {kind: 'projects', projectIds: [projectId]},
    {kind: 'quickLinks', links: [{label: 'Поиск накладных', href: '/search'}]},
    {kind: 'recentlyCreated', ...period, source},
    {kind: 'resolutionTime', ...period, source},
    {kind: 'roadMap', projectIds: [projectId], days: 30},
    {kind: 'sprintHealth', boardId},
    {kind: 'sprintBurndown', boardId},
    {kind: 'timeSince', ...period, dateField: 'due', source},
    {kind: 'timeToFirstResponse', ...period, source},
    {kind: 'voted', source},
    {kind: 'watched', source},
    {kind: 'heatMap', field: 'labels', source},
    {kind: 'agileWallboard', boardId},
    {kind: 'versionReport', projectId, versionId},
    {kind: 'workloadPie', field: 'assignee', measure: 'original', source},
    {kind: 'richText', document: {type: 'doc', version: 1, content: [{type: 'paragraph',
      content: [{type: 'text', text: 'Памятка смены'}]}]}},
    {kind: 'spacer', height: 48},
  ] satisfies GadgetSettings[];
  const primary = widgets.slice(0, 24).map((widget, index) => ({...widget, id: randomUUID(), column: index % 3}));
  const supplemental = widgets.slice(24).map(widget => ({...widget, id: randomUUID(), column: 0}));
  const first = await createDashboard(page, headers, 'Сводка северного склада', primary, 3);
  const rest = await createDashboard(page, headers, 'Памятка и трудозатраты', supplemental, 2);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));

  for (const language of ['ru', 'en'] as const) {
    await body(page.request.patch('/api/profile', {
      headers, data: {name: administrator.name, language, theme: 'system'},
    }), 200);
    for (const [label, dashboard, group] of [['gadgets', first, primary], ['remaining', rest, supplemental]] as const) {
      await page.goto('/dashboards/' + dashboard.id);
      for (const {kind} of group) if (kind !== 'spacer') {
        const gadget = article(page, kind, language);
        await expect(gadget.locator('.dashboard-widget-content')).toBeVisible();
        await expect(gadget.getByRole('alert')).toHaveCount(0);
      }
      const edit = page.getByRole('button', {name: language === 'ru' ? 'Изменить' : 'Edit', exact: true});
      if (label === 'remaining') await edit.click(); // Display the spacer settings alongside its live layout.
      for (const width of [1440, 390]) for (const theme of ['light', 'dark'] as const) {
        await viewport(page, width, theme, language);
        if (label === 'gadgets') await inspectCharts(page, language, configured.columns.filter(column => !column.backlog).length);
        const suffix = '-' + language + '-' + width + '-' + theme + '.png';
        await saveEvidenceScreenshot(page, join('dashboard-review', label + suffix), {fullPage: true, animations: 'disabled'});
        for (const {kind} of group)
          await saveEvidenceScreenshot(article(page, kind, language), join('dashboard-review', kind + suffix), {animations: 'disabled'});
      }
    }
    await page.goto('/admin/dashboards/system');
    await expect(article(page, 'introduction', language).locator('.dashboard-introduction')).toBeVisible();
    for (const width of [1440, 390]) for (const theme of ['light', 'dark'] as const) {
      await viewport(page, width, theme, language);
      await saveEvidenceScreenshot(page, join('dashboard-review', 'admin-system-' + language + '-' + width + '-' + theme + '.png'), {
        fullPage: true, animations: 'disabled'
      });
    }
  }
  expect(errors).toEqual([]);
});
