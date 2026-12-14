import type { APIResponse } from '@playwright/test';
import type { Board, Issue, IssueOptions, Project, ReleaseVersion, Sprint } from '../packages/shared/src';
import { expect, projectKey, signIn, test } from './fixtures';
import { captureScreen } from './screen-audit';

test.use({locale: 'ru-RU', timezoneId: 'UTC'});

async function body<T>(pending: Promise<APIResponse>, status: number) {
  const response = await pending;
  const payload = await response.text();
  expect(response.status(), payload).toBe(status);
  return JSON.parse(payload) as T;
}

test('board reports offer the eleven new views and apply report filters by keyboard', async ({page, baseURL, administrator}) => {
  test.setTimeout(180_000);
  const headers = await signIn(page.request, administrator, baseURL!);
  const project = await body<Project>(page.request.post('/api/projects', {
    headers, data: {name: 'Складские отчёты', key: projectKey('OTCH')},
  }), 201);
  const path = '/projects/' + project.id;
  const reports = path + '/reports';
  const request = page.request;
  await page.goto(reports);
  await expect(page.getByRole('link', {name: 'По задачам', exact: true})).toBeVisible();

  const boards = await body<{items: Board[]}>(request.get('/api' + path + '/boards'), 200);
  const boardApi = '/api/boards/' + boards.items.find(item => item.kind === 'scrum')!.id;
  const board = await body<Board>(request.get(boardApi), 200);
  const configured = await body<Board>(request.patch(boardApi, {headers, data: {
    version: board.version, name: board.name, swimlanes: board.swimlanes,
    columns: board.columns.map(({id, name, wipLimit, backlog, statusIds}) => ({id, name, wipLimit, backlog, statusIds})),
    quickFilters: [{name: 'Готово к отправке', q: 'labels = route'}, {name: 'Отдел логистики', q: 'labels = logistics'}],
  }}), 200);
  const today = new Date();
  const day = today.toISOString().slice(0, 10);
  const yesterday = new Date(today.valueOf() - 86_400_000).toISOString().slice(0, 10);
  const version = await body<ReleaseVersion>(request.post('/api' + path + '/versions', {
    headers, data: {name: 'Поставка на север 4.2', startDate: yesterday},
  }), 201);
  const options = await body<IssueOptions>(request.get('/api' + path + '/issue-options'), 200);
  const create = (data: object) => body<Issue>(request.post('/api' + path + '/issues', {headers, data}), 201);
  const epic = await create({title: 'Северный распределительный центр', typeId: options.types.find(type => type.epic)!.id});
  const first = await create({
    title: 'Подготовить накладную', parentId: epic.id, labels: ['route', 'logistics'],
    extensions: {fixVersions: [version.id], storyPoints: 5},
  });
  const second = await create({
    title: 'Проверить подъездную дорогу', parentId: epic.id, labels: ['route'],
    extensions: {storyPoints: 3, fixVersions: [version.id]},
  });
  const done = options.statuses.find(status => status.category === 'done')!.id;
  await create({title: 'Обновить каталог упаковки', statusId: done, extensions: {storyPoints: 2}});
  for (const title of ['Сверить журнал приёмки', 'Обновить расписание водителей', 'Проверить зоны хранения', 'Подписать допуск перевозчика'])
    await create({title});
  const sprint = await body<Sprint>(request.post(boardApi + '/sprints', {
    headers, data: {name: 'Подготовка маршрута'},
  }), 201);
  await body(request.post(boardApi + '/move', {headers, data: {
    version: configured.version, issueIds: [first.id, second.id], sprintId: sprint.id,
  }}), 200);
  await body(request.post(boardApi + '/sprints/' + sprint.id + '/start', {
    headers, data: {name: sprint.name, goal: '', startDate: day, endDate: day},
  }), 200);

  async function evidence(kind: string) {
    const findings = await captureScreen(page, 'report-navigation-and-filters', kind);
    for (const result of Object.values(findings)) {
      expect(result.nativeControls).toEqual([]);
      expect(result.truncated).toEqual([]);
    }
  }

  await page.goto(reports + '?kind=burnup&board=' + board.id);
  const burnup = page.getByRole('region', {name: 'Диаграмма наращивания', exact: true});
  await expect(burnup.getByRole('img')).toBeVisible();
  await expect.poll(() => burnup.getByRole('img').evaluate(element => {
    if (!(element instanceof HTMLCanvasElement)) return false;
    const pixels = element.getContext('2d')?.getImageData(0, 0, element.width, element.height).data;
    if (!pixels) return false;
    const style = getComputedStyle(element);
    const missing = new Set([0,1].map(index => Number.parseInt(style.getPropertyValue('--report-color-' + index).trim().slice(1), 16)));
    for (let pixel = 0; pixel < pixels.length && missing.size; pixel += 4) {
      if (pixels[pixel + 3] === 255) missing.delete(pixels[pixel]! * 65536 + pixels[pixel + 1]! * 256 + pixels[pixel + 2]!);
    }
    return missing.size === 0;
  }), {message: 'The chart shows both actual series immediately after the sprint starts'}).toBe(true);
  await evidence('burnup');
  await burnup.getByRole('button', {name: 'Таблица'}).press('Enter');
  await expect.soft(burnup.getByRole('columnheader', {name: 'Ориентир', exact: true})).toBeVisible();
  const actualBurnupRows = burnup.getByRole('row').filter({has: page.getByRole('cell', {name: '0', exact: true})});
  await expect(actualBurnupRows.last().getByRole('cell').nth(1)).toHaveText('8');
  for (const name of ['Готово к отправке', 'Отдел логистики']) {
    const filter = page.getByRole('button', {name, exact: true});
    await filter.press('Enter');
    await expect(filter).toHaveAttribute('aria-pressed', 'true');
  }
  await expect(actualBurnupRows.last().getByRole('cell').nth(1)).toHaveText('5');
  expect(new URL(page.url()).searchParams.getAll('quickFilterId')).toEqual(configured.quickFilters.map(filter => filter.id));
  await page.reload();
  await expect(actualBurnupRows.last().getByRole('cell').nth(1)).toHaveText('5');
  await page.getByRole('combobox', {name: 'Эпик', exact: true}).selectOption(epic.id);
  await expect(page).toHaveURL(url => url.searchParams.get('epicId') === epic.id);
  await page.getByRole('combobox', {name: 'Версия', exact: true}).selectOption(version.id);
  await expect(page).toHaveURL(url => url.searchParams.get('epicId') === epic.id &&
    url.searchParams.get('versionId') === version.id);
  await expect(actualBurnupRows.last().getByRole('cell').nth(1)).toHaveText('5');
  await evidence('report-filters');
  await body(request.patch('/api/issues/' + second.key, {headers, data: {statusId: done}}), 200);

  const screens = [
    ['createdResolved', 'Поток создания и закрытия'],
    ['recentlyCreated', 'Новые задачи по периодам'],
    ['averageAge', 'Возраст открытых задач'],
    ['resolutionTime', 'Время до решения'],
    ['timeSince', 'Количество задач по полю даты'],
    ['groupBy', 'Группировка задач по одному полю'],
    ['epicReport', 'Ход работы над эпиком'],
    ['epicBurndown', 'Сгорание эпика'],
    ['releaseBurndown', 'Оставшаяся работа к выпуску'],
    ['versionReport', 'Прогноз выпуска'],
  ] as const;
  for (const [kind, name] of screens) {
    const params = new URLSearchParams({kind, board: board.id});
    if (kind.startsWith('epic')) params.set('epicId', epic.id);
    if (kind === 'releaseBurndown' || kind === 'versionReport') params.set('versionId', version.id);
    await page.goto(reports + '?' + params);
    const panel = page.getByRole('region', {name, exact: true});
    await expect(panel.getByRole('heading', {name, exact: true})).toBeVisible();
    if (kind === 'epicBurndown' || kind === 'releaseBurndown') await expect(panel.getByRole('img')).toBeVisible();
    if (kind === 'versionReport') await expect(panel.getByText('Прогноз завершения', {exact: true})).toBeVisible();
    await evidence(kind);
    if (kind === 'groupBy') {
      const expand = panel.getByText('Показать все задачи', {exact: true});
      const expanding = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/reports/group-issues'));
      await expand.press('Enter');
      const expanded = await expanding;
      expect(expanded.status(), await expanded.text()).toBe(200);
      await expect(panel.getByRole('status')).toContainText(/Показано \d+ из \d+ задач/);
      await evidence('groupBy-issues');
    }
  }
  await page.goto(reports + '?kind=groupBy&board=' + board.id);
  const grouping = page.getByRole('combobox', {name: 'Поле', exact: true});
  await expect(grouping.locator('option[value="fixVersions"]')).toHaveText('Версии исправления');
  await grouping.selectOption('fixVersions');
  const versionGroup = page.getByRole('article', {name: version.name, exact: true});
  await expect(versionGroup.getByRole('link', {name: first.key, exact: true})).toBeVisible();
  await expect(versionGroup.getByRole('link', {name: second.key, exact: true})).toBeVisible();
  await evidence('groupBy-fixVersions');

  const marker = await body<ReleaseVersion>(request.post('/api' + path + '/versions', {
    headers, data: {name: '3.1', releaseDate: day},
  }), 201);
  await body(request.post('/api' + path + '/versions/' + marker.id + '/release', {headers}), 200);
  await page.goto(reports + '?kind=createdResolved&board=' + board.id);
  const createdResolved = page.getByRole('region', {name: 'Поток создания и закрытия', exact: true});
  const unresolved = page.getByRole('button', {name: 'Показать нерешённые задачи'});
  await unresolved.press('Enter');
  await expect(unresolved).toHaveAttribute('aria-pressed', 'true');
  await expect(createdResolved.getByText('Не решено', {exact: true})).toBeVisible();
  await page.getByRole('combobox', {name: 'Отметки релизов'}).selectOption('major');
  await expect(createdResolved.getByRole('list', {name: 'Отметки релизов'})).toContainText('3.1');
  await expect(createdResolved.getByText('Не решено', {exact: true})).toBeVisible();
  await evidence('createdResolved-release-markers');

  await page.goto(reports + '?kind=createdResolved&interval=month&from=2023-01-01&to=2025-12-31&board=' + board.id);
  await expect(createdResolved).toBeVisible();
  await page.getByRole('combobox', {name: 'Группировать по', exact: true}).selectOption('day');
  await page.getByRole('button', {name: 'Применить', exact: true}).press('Enter');
  await expect(page.getByText('Укажите период до 300 дней и проверьте порядок дат.')).toBeVisible();
});
