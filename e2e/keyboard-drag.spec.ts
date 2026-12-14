import { randomUUID } from 'node:crypto';
import type { Board, Dashboard, Issue, Project, Sprint } from '../packages/shared/src';
import { expect, projectKey, signIn, test } from './fixtures';
import { captureScreen } from './screen-audit';

test('keyboard move places a backlog issue after a chosen sprint issue', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const create = async <T>(path: string, data: object): Promise<T> => {
    const response = await page.request.post('/api' + path, {headers, data});
    expect(response.status(), await response.text()).toBe(201);
    return await response.json() as T;
  };
  const project = await create<Project>('/projects', {key: projectKey('DRAG'), name: 'Поставка оборудования'});
  const path = '/projects/' + project.id;
  const board = await create<Board>(path + '/boards', {name: 'Приёмка оборудования', kind: 'scrum'});
  const sprint = await create<Sprint>('/boards/' + board.id + '/sprints', {name: 'Инвентаризация склада'});
  const first = await create<Issue>(path + '/issues', {title: 'Сверить накладную'});
  const last = await create<Issue>(path + '/issues', {title: 'Проверить пломбы'});
  const picked = await create<Issue>(path + '/issues', {title: 'Замерить габариты ящиков'});
  const scheduled = await page.request.post('/api/boards/' + board.id + '/move', {
    headers, data: {version: board.version, issueIds: [first.id, last.id], sprintId: sprint.id},
  });
  expect(scheduled.status(), await scheduled.text()).toBe(200);

  await page.goto(path + '/boards?board=' + board.id + '&view=backlog');
  const menuName = 'Действия с задачей ' + picked.key;
  await page.getByLabel(menuName).press('Enter');
  await page.locator('.backlog-row').filter({hasText: picked.key}).getByRole('button', {name: 'Переместить', exact: true}).press('Enter');
  const move = page.getByRole('dialog', {name: 'Перемещение задач'});
  await expect(move.getByLabel('Куда переместить')).toBeFocused();
  await move.getByLabel('Куда переместить').press('ArrowDown');
  const position = move.getByLabel('Положение в списке');
  await expect(position.getByRole('option', {name: 'После ' + first.key})).toBeAttached();
  await position.focus();
  await position.press('End');
  await position.press('ArrowUp');
  await position.press('ArrowUp');
  await expect(position.locator('option:checked')).toHaveText('После ' + first.key);
  await captureScreen(page, 'keyboard-drag', 'backlog-placement');
  await move.getByRole('button', {name: 'Переместить', exact: true}).press('Enter');
  const sprintRows = page.locator('.backlog-group').filter({hasText: sprint.name}).locator('.backlog-issue-link code');
  await expect(sprintRows).toHaveText([first.key, picked.key, last.key]);
  await expect(page.getByRole('status').filter({hasText:'Порядок задач обновлён'})).toBeVisible();
  await expect(page.getByLabel(menuName)).toBeFocused();
});

test('keyboard board move applies the same status transition and restores focus on its card', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const created = await page.request.post('/api/projects', {headers, data: {key: projectKey('CARD'), name: 'Поставка запчастей'}});
  expect(created.status(), await created.text()).toBe(201);
  const project = await created.json() as Project;
  const path = '/projects/' + project.id;
  const boardResponse = await page.request.post('/api' + path + '/boards', {
    headers, data: {name: 'Осмотр запчастей', kind: 'kanban'},
  });
  expect(boardResponse.status(), await boardResponse.text()).toBe(201);
  const board = await boardResponse.json() as Board;
  const [origin, destination] = board.columns.filter(({backlog}) => !backlog);
  expect(origin && destination).toBeTruthy();
  const issueResponse = await page.request.post('/api' + path + '/issues', {headers, data: {title: 'Осмотреть кран перед монтажом', statusId: origin!.statusIds[0]}});
  expect(issueResponse.status(), await issueResponse.text()).toBe(201);
  const issue = await issueResponse.json() as Issue;

  await page.goto(path + '/boards?board=' + board.id);
  const handle = page.getByRole('button', {name: 'Переместить задачу ' + issue.key});
  await handle.press('Enter');
  const dialog = page.getByRole('dialog', {name: 'Переместить', exact: true});
  const column = dialog.getByLabel('Колонка', {exact: true});
  await expect(column).toBeFocused();
  await column.press('ArrowDown');
  await expect(column).toHaveValue(destination!.id);
  await column.press('Escape');
  await expect(handle).toBeFocused();
  await expect(page.getByRole('group', {name:origin!.name, exact:true}).getByRole('article', {name: issue.key})).toBeVisible();
  await handle.press('Enter');
  await column.press('ArrowDown');
  await captureScreen(page, 'keyboard-drag', 'board-placement');
  await dialog.getByRole('button', {name:'Переместить', exact:true}).press('Enter');
  await expect(page.getByRole('group', {name:destination!.name, exact:true}).getByRole('article', {name: issue.key})).toBeVisible();
  await expect(page.getByRole('status').filter({hasText:'Задачи перемещены.'})).toHaveCount(1);
  await expect(handle).toBeFocused();
  const updated = await page.request.get('/api/issues/' + issue.key);
  expect(updated.status()).toBe(200);
  expect(destination!.statusIds).toContain((await updated.json() as Issue).status.id);
});

test('keyboard dashboard move announces its column and position and persists on save', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const target = randomUUID();
  const response = await page.request.post('/api/dashboards', {
    headers, data: {name: 'Операции терминала', columns: 2, widgets: [
      {id: target, column: 0, kind: 'assigned', source: {kind: 'tql', q: ''}},
      {id: randomUUID(), column: 1, kind: 'activity', source: {kind: 'tql', q: ''}},
    ]},
  });
  expect(response.status(), await response.text()).toBe(201);
  const dashboard = await response.json() as Dashboard;
  const path = '/dashboards/' + dashboard.id;
  await page.goto(path);
  await expect(page.getByRole('link', {name:'Открыть в поиске', exact:true})).toBeVisible();
  const configure = page.getByRole('button', {name: 'Настроить', exact: true});
  await configure.focus();
  await expect(configure).toBeFocused();
  await page.keyboard.press('Enter');
  const handle = page.getByLabel('Переместить «Назначено мне»');
  await expect(handle).toBeVisible();
  await handle.press('Enter');
  await page.getByRole('button', {name:'Вправо', exact:true}).press('Enter');
  const column = page.getByRole('region', {name:'Колонка 2', exact:true});
  await expect(column.getByLabel('Переместить «Назначено мне»')).toBeFocused();
  await expect(page.getByRole('status').filter({hasText:'«Назначено мне»: колонка 2, позиция 2'})).toHaveCount(1);

  await handle.press('Enter');
  await column.getByRole('button', {name:'Выше', exact:true}).press('Enter');
  await expect(page.getByRole('status').filter({hasText:'«Назначено мне»: колонка 2, позиция 1'})).toHaveCount(1);
  await page.getByRole('button', {name:'Сохранить изменения', exact:true}).press('Enter');
  await expect.poll(async () => (await (await page.request.get('/api' + path)).json() as Dashboard).widgets[0]?.id).toBe(target);
});

test('keyboard screen field reorder announces the destination and retains focus on the field', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const created = await page.request.post('/api/projects', {headers, data: {key: projectKey('LAY'), name: 'Макет приёмки'}});
  expect(created.status(), await created.text()).toBe(201);
  const project = await created.json() as Project;
  await page.goto('/projects/' + project.id + '/settings/screens');
  const details = page.getByRole('region', {name:'Подробности', exact:true});
  const field = details.getByLabel('Раздел поля «Приоритет»', {exact:true});
  await details.getByRole('button', {name:'Поднять «Приоритет»', exact:true}).press('Enter');
  await expect(field).toBeFocused();
  await expect(page.getByRole('status').filter({hasText:/«Приоритет»: раздел «Подробности», позиция [0-9]+/})).toHaveCount(1);
  await page.locator('.screen-layout').getByRole('button', {name:'Сохранить', exact:true}).press('Enter');
  await expect(page.getByRole('status').filter({hasText:'Раскладка сохранена'})).toBeVisible();
});

test('board j and k focus cards, while n and p focus adjacent column headings', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const created = await page.request.post('/api/projects', {headers, data: {key: projectKey('NAV'), name: 'Проверка схемы склада'}});
  expect(created.status(), await created.text()).toBe(201);
  const project = await created.json() as Project;
  const path = '/projects/' + project.id;
  const response = await page.request.post('/api' + path + '/boards', {
    headers, data: {name: 'Инвентаризация', kind: 'kanban'},
  });
  expect(response.status(), await response.text()).toBe(201);
  const board = await response.json() as Board;
  const [first, second] = board.columns.filter(({backlog}) => !backlog);
  for (const [title, statusId] of [
    ['Разметить места хранения', first!.statusIds[0]],
    ['Пересчитать паллеты', first!.statusIds[0]],
    ['Проверить накладные', second!.statusIds[0]],
  ]) {
    const created = await page.request.post('/api' + path + '/issues', {headers, data: {title, statusId}});
    expect(created.status(), await created.text()).toBe(201);
  }

  await page.goto(path + '/boards?board=' + board.id);
  const firstCard = page.getByRole('link', {name:'Разметить места хранения', exact:true});
  await expect(firstCard).toBeVisible();
  await page.keyboard.press('j');
  await expect(firstCard).toBeFocused();
  await page.keyboard.press('j');
  await expect(page.getByRole('link', {name:'Пересчитать паллеты', exact:true})).toBeFocused();
  await page.keyboard.press('k');
  await expect(firstCard).toBeFocused();
  await page.keyboard.press('n');
  await expect(page.getByRole('heading', {name:second!.name, exact:true})).toBeFocused();
  await page.keyboard.press('j');
  await expect(page.getByRole('link', {name:'Проверить накладные', exact:true})).toBeFocused();
  await page.keyboard.press('p');
  await expect(page.getByRole('heading', {name:first!.name, exact:true})).toBeFocused();
});
