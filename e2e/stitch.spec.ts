import {saveEvidenceScreenshot} from './screenshots';
import { type APIResponse, type BrowserContext, type Locator, type Page, type Response } from '@playwright/test';
import { join } from 'node:path';
import { mentionToken } from '../packages/shared/src';
import type {
  Board, BurndownReport, Dashboard, DashboardData, Issue, Notification, Page as ResultPage,
  Project, QueryIssue, QuerySavedFilter, Sprint, SprintReport, VelocityReport, WorkflowState,
} from '../packages/shared/src';
import { expect, projectKey, signIn, test, uniqueEmail } from './fixtures';

const executor = {name: 'Пример Исполнителя', email: uniqueEmail('stitch-executor'), password: 'Приёмка-Поставок-839'};
const observer = {name: 'Наблюдающий Пример', email: uniqueEmail('stitch-observer'), password: 'Наблюдение-Склад-184'};
const projectName = 'Северный терминал';
const fieldName = 'Акт приёмки';
const screenName = 'Подтвердить приёмку';
const restrictedLevel = 'Внутреннее согласование';
const sprintName = 'Поставка к открытию терминала';
const filterName = 'Акты активного спринта';
const dashboardName = 'Приёмка поставок';

async function body<T>(response: APIResponse | Response, status: number): Promise<T> {
  const text = response.status() === 204 ? '' : await response.text();
  expect(response.status(), text).toBe(status);
  return (text ? JSON.parse(text) : undefined) as T;
}

async function capture(page: Page, step: string, dark = false, target?: Locator) {
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: width === 390 ? 844 : 960});
    await target?.scrollIntoViewIfNeeded();
    for (const theme of dark ? (['light', 'dark'] as const) : (['light'] as const)) {
      await page.emulateMedia({colorScheme: theme, reducedMotion: 'reduce'});
      await page.evaluate(() => document.fonts.ready);
      await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe(theme);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await saveEvidenceScreenshot(page, join('stitch-scenario', step + '-ru-' + width + '-' + theme + '.png'), {
        animations: 'disabled', fullPage: true
      });
    }
  }
  await page.setViewportSize({width: 1440, height: 960});
  await page.emulateMedia({colorScheme: 'light'});
}

function responseFor(page: Page, method: string, path: string) {
  return page.waitForResponse(response =>
    response.request().method() === method && new URL(response.url()).pathname === path);
}

async function invite(admin: Page, context: BrowserContext, headers: Record<string, string>, person: typeof executor) {
  const {name, email, password} = person;
  const {url, userId} = await body<{url: string; userId: string}>(
    await admin.request.post('/api/invites', {headers, data: {name, email}}), 201,
  );
  await body(await context.request.post('/api/invites/accept', {
    headers, data: {token: new URL(url).searchParams.get('token'), password},
  }), 204);
  await body(await context.request.post('/api/auth/login', {headers, data: {email, password}}), 200);
  return userId;
}

async function configureWorkflow(page: Page, projectPath: string) {
  const workflowPath = '/api' + projectPath + '/workflow';
  const {live} = await body<WorkflowState>(await page.request.get(workflowPath), 200);
  const done = live.statuses.find(({category}) => category === 'done')!;
  await page.goto(projectPath + '/settings/workflow');
  await page.getByRole('button', {name: 'Создать черновик', exact: true}).click();
  await page.locator('.wf-edges').getByRole('button', {name: done.name, exact: true}).click();
  const edit = page.getByRole('dialog', {name: 'Настроить переход'});
  await edit.getByLabel('Название', {exact: true}).fill(screenName);
  await edit.locator('[name="requiredFields"]').and(edit.getByRole('checkbox', {name: fieldName, exact: true})).check();
  await edit.locator('[name="screenFields"]').and(edit.getByRole('checkbox', {name: fieldName, exact: true})).check();
  await edit.locator('[name="screenFields"]').and(edit.getByRole('checkbox', {name: 'Описание', exact: true})).check();
  await capture(page, '03-workflow-screen', true);
  await edit.getByRole('button', {name: 'Применить', exact: true}).click();
  const saved = responseFor(page, 'PUT', workflowPath + '/draft');
  await page.getByRole('button', {name: 'Сохранить черновик'}).click();
  await body(await saved, 200);
  await page.getByRole('button', {name: 'Опубликовать', exact: true}).click();
  const published = responseFor(page, 'POST', workflowPath + '/publish');
  await page.getByRole('dialog', {name: 'Публикация процесса'}).getByRole('button', {name: 'Опубликовать'}).click();
  const state = await body<WorkflowState>(await published, 200);
  expect(state.draft).toBeNull();
  await expect(page.locator('.wf-mode')).toHaveText('Опубликовано');
  await capture(page, '04-workflow-published');
  return done;
}

async function configurePermissions(page: Page, projectPath: string) {
  const name = 'Приёмка и контроль · ' + projectPath.split('/').at(-1);
  await page.goto('/admin/permissions');
  await page.getByLabel('Название новой схемы').fill(name);
  const created = responseFor(page, 'POST', '/api/permissions/schemes');
  await page.getByRole('button', {name: 'Создать копию'}).click();
  await body(await created, 201);
  const scheme = page.getByLabel('Схема прав', {exact: true});
  await expect(scheme.locator('option:checked')).toHaveText(name);
  const schemeId = await scheme.inputValue();
  await page.getByRole('button', {name: 'Изменить · Изменение задач', exact: true}).click();
  await page.getByLabel('Тип получателя').selectOption('author');
  await page.getByRole('button', {name: 'Добавить', exact: true}).click();
  const updated = responseFor(page, 'PATCH', '/api/permissions/schemes/' + schemeId);
  await page.getByRole('button', {name: 'Сохранить изменения'}).click();
  await body(await updated, 200);
  await page.goto(projectPath + '/settings/permissions');
  await page.getByLabel('Схема прав', {exact: true}).selectOption(schemeId);
  await page.getByRole('button', {name: 'Назначить схему'}).click();
  await expect(page.getByText('Автор задачи', {exact: true})).toBeVisible();
  await capture(page, '05-permission-scheme');
  await page.getByRole('link', {name: 'Уровни безопасности'}).click();
  await page.getByRole('button', {name: 'Создать уровень'}).click();
  await page.getByLabel('Название', {exact: true}).fill(restrictedLevel);
  for (const role of ['Администратор', 'Участник']) {
    await page.getByLabel('Роль', {exact: true}).selectOption({label: role});
    await page.getByRole('button', {name: 'Добавить', exact: true}).click();
  }
  await page.getByRole('button', {name: 'Сохранить изменения'}).click();
  await expect(page.locator('.perm-records')).toContainText(restrictedLevel);
  await capture(page, '06-security-level');
}

async function createIssue(page: Page, project: string, title: string, options: {
  parent?: Issue; points?: number; field?: string; frame?: string;
} = {}) {
  if (options.parent) await page.goto('/browse/' + options.parent.key);
  else await page.goto(project + '/issues');
  const action = options.parent ? 'Создать подзадачу' : 'Создать задачу';
  await page.getByRole('button', {name: action, exact: true}).click();
  const form = page.getByRole('dialog', {name: action});
  await form.getByLabel('Заголовок', {exact: true}).fill(title);
  if (options.points !== undefined) await form.getByLabel('Баллы сложности').fill(String(options.points));
  if (options.field) await form.getByLabel(fieldName, {exact: true}).fill(options.field);
  if (options.frame) await capture(page, options.frame);
  const submitted = responseFor(page, 'POST', '/api' + project + '/issues');
  await form.getByRole('button', {name: action, exact: true}).click();
  const issue = await body<Issue>(await submitted, 201);
  await expect(form).toBeHidden();
  return issue;
}

async function expectConcealed(page: Page, path: string, issues: Issue[]) {
  for (const issue of issues) {
    await expect(page.locator('main').getByText(issue.title, {exact: true})).toHaveCount(0);
    await expect(page.locator('main').getByRole('link', {name: issue.key, exact: true})).toHaveCount(0);
    await body(await page.request.get('/api/issues/' + issue.key), 404);
  }
  expect(new URL(page.url()).pathname).toBe(path);
}

async function findIssues(page: Page, q: string, view: 'member' | 'observer') {
  await page.goto('/search');
  await page.getByRole('button', {name: 'TQL', exact: true}).click();
  const editor = page.getByLabel('Запрос TQL', {exact: true});
  await editor.fill(q);
  await expect(page.getByRole('listbox', {name: 'Подсказки'})).toBeVisible();
  await capture(page, '14a-tql-suggestions-' + view);
  const found = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === '/api/query/search' && url.searchParams.get('q') === q;
  });
  await page.getByRole('button', {name: 'Найти задачи', exact: true}).click();
  return body<ResultPage<QueryIssue> & {count: number}>(await found, 200);
}

async function saveFilter(page: Page, projectId: string) {
  await page.getByRole('button', {name: 'Сохранить фильтр'}).click();
  const dialog = page.getByRole('dialog', {name: 'Сохранить фильтр'});
  await dialog.getByLabel('Название фильтра').fill(filterName);
  await dialog.getByLabel('Доступ', {exact: true}).selectOption('project');
  await dialog.getByLabel('Проект', {exact: true}).selectOption(projectId);
  const saved = responseFor(page, 'POST', '/api/query/filters');
  await dialog.getByRole('button', {name: 'Сохранить', exact: true}).click();
  const filter = await body<QuerySavedFilter>(await saved, 201);
  await expect(page.getByRole('heading', {name: filterName})).toBeVisible();
  await capture(page, '16-saved-filter');
  return filter;
}

async function createDashboard(page: Page, projectId: string, filter: QuerySavedFilter) {
  await page.goto('/dashboards');
  await page.getByRole('button', {name: 'Создать дашборд'}).click();
  const form = page.getByRole('dialog', {name: 'Создать дашборд'});
  await form.getByLabel('Название дашборда').fill(dashboardName);
  await form.getByLabel('Доступ', {exact: true}).selectOption('project');
  await form.getByLabel('Проект', {exact: true}).selectOption(projectId);
  const created = responseFor(page, 'POST', '/api/dashboards');
  await form.getByRole('button', {name: 'Создать дашборд'}).click();
  const dashboard = await body<Dashboard>(await created, 201);
  await page.getByRole('button', {name: 'Настроить', exact: true}).click();
  await page.getByRole('button', {name: 'Добавить виджет', exact: true}).click();
  const widget = page.getByRole('dialog', {name: 'Добавить виджет'});
  await widget.getByLabel('Источник задач').selectOption('filter');
  await widget.getByLabel('Сохранённый фильтр', {exact: true}).selectOption(filter.id);
  await widget.getByRole('button', {name: 'Добавить виджет', exact: true}).click();
  const updated = responseFor(page, 'PATCH', '/api/dashboards/' + dashboard.id);
  await page.getByRole('button', {name: 'Сохранить изменения', exact: true}).click();
  const saved = await body<Dashboard>(await updated, 200);
  expect(saved.widgets[0]?.source).toEqual({kind: 'filter', id: filter.id});
  return saved;
}

test.use({actionTimeout: 10_000, locale: 'ru-RU', launchOptions: {args: ['--disable-gpu']}});

test('Scrum delivery links workflow, security, sprint TQL, dashboard, notifications and reports', async ({page, browser, baseURL, administrator}) => {
  test.setTimeout(180_000);
  const headers = await signIn(page.request, administrator, baseURL!);
  const memberContext = await browser.newContext({baseURL, locale: 'ru-RU'});
  const viewerContext = await browser.newContext({baseURL, locale: 'ru-RU'});
  try {
    const errors: string[] = [];
    const member = await memberContext.newPage();
    const viewer = await viewerContext.newPage();
    for (const tab of [page, member, viewer]) tab.on('pageerror', error => errors.push(error.message));
    const project = await test.step('Администратор создаёт проект и поле', async () => {
      await page.goto('/projects/new');
      await page.getByLabel('Название', {exact: true}).fill(projectName);
      await page.getByLabel('Ключ', {exact: true}).fill(projectKey('NORD'));
      await capture(page, '01-new-project');
      const saved = responseFor(page, 'POST', '/api/projects');
      await page.getByRole('button', {name: 'Создать проект', exact: true}).click();
      const created = await body<Project>(await saved, 201);
      await page.goto('/projects/' + created.id + '/custom-fields');
      await page.getByRole('button', {name: 'Создать поле'}).click();
      const dialog = page.getByRole('dialog', {name: 'Создать поле'});
      await dialog.getByLabel('Название поля').fill(fieldName);
      await dialog.getByRole('button', {name: 'Сохранить', exact: true}).click();
      await expect(page.locator('.cf-definitions')).toContainText(fieldName);
      await capture(page, '02-custom-field');
      return created;
    });
    const path = '/projects/' + project.id;
    const api = '/api' + path;
    const done = await test.step('Администратор публикует процесс и настраивает права', async () => {
      const status = await configureWorkflow(page, path);
      await configurePermissions(page, path);
      return status;
    });
    const memberId = await invite(page, memberContext, headers, executor);
    const viewerId = await invite(page, viewerContext, headers, observer);
    await body(await page.request.post(api + '/members', {headers, data: {userId: memberId, role: 'member'}}), 201);
    const {complete, pending, secret, concealedChild} = await test.step('Участник создаёт задачи и подзадачи, уровень закрывает часть работ', async () => {
      const complete = await createIssue(member, path, 'Принять накладную от перевозчика', {points: 5, frame: '07-create-issue'});
      const pending = await createIssue(member, path, 'Проверить пломбы вечерней смены', {points: 3});
      const child = await createIssue(member, path, 'Сверить количество паллет', {parent: complete, frame: '08-create-subtask'});
      expect(child.parentId).toBe(complete.id);
      const secret = await createIssue(member, path, 'Проверить штраф по закрытому договору', {
        points: 13, field: 'накладная по закрытому договору',
      });
      await page.goto('/browse/' + secret.key);
      const level = page.getByLabel('Уровень безопасности', {exact: true});
      const changed = responseFor(page, 'PUT', '/api/issues/' + secret.key + '/security');
      await level.selectOption({label: restrictedLevel});
      await body(await changed, 204);
      await expect(level.locator('option:checked')).toHaveText(restrictedLevel);
      await capture(page, '09-assign-security');
      const concealedChild = await createIssue(member, path, 'Приложить внутренний расчёт штрафа', {parent: secret});
      expect(concealedChild.parentId).toBe(secret.id);
      for (const issue of [secret, concealedChild])
        await body(await viewer.request.get('/api/issues/' + issue.key), 404);
      await body(await page.request.post(api + '/members', {headers, data: {userId: viewerId, role: 'viewer'}}), 201);
      const hiddenMention = await body<{error: {code: string}}>(await member.request.post('/api/issues/' + concealedChild.key + '/comments', {
        headers, data: {body: 'Закрытый расчёт подготовлен. ' + mentionToken(viewerId)},
      }), 400);
      expect(hiddenMention.error.code).toBe('INVALID_INPUT');
      await body(await member.request.post('/api/issues/' + concealedChild.key + '/comments', {
        headers, data: {body: 'Закрытый расчёт подготовлен.'},
      }), 201);
      await viewer.goto(path + '/issues');
      await expect(viewer.locator('.issue-table').getByText(complete.title, {exact: true})).toBeVisible();
      await expectConcealed(viewer, path + '/issues', [secret, concealedChild]);
      await capture(viewer, '10-visible-issues');
      return {complete, pending, secret, concealedChild};
    });
    const hidden = [secret, concealedChild];
    const {board, sprint} = await test.step('Scrum-доска и планирование спринта', async () => {
      await page.goto(path + '/boards');
      await page.getByRole('button', {name: 'Создать доску'}).click();
      const creator = page.getByRole('dialog', {name: 'Создать доску'});
      await creator.getByLabel('Название доски').fill('Scrum северного склада');
      await creator.getByLabel('Тип доски').selectOption('scrum');
      const created = responseFor(page, 'POST', api + '/boards');
      await creator.getByRole('button', {name: 'Создать доску'}).click();
      const board = await body<Board>(await created, 201);
      const backlog = path + '/boards?' + new URLSearchParams({board: board.id, view: 'backlog'});
      await member.goto(backlog);
      await member.getByRole('button', {name: 'Создать спринт'}).click();
      const planning = member.getByRole('dialog', {name: 'Создать спринт'});
      await planning.getByLabel('Название спринта').fill(sprintName);
      await planning.getByLabel('Цель спринта').fill('Сверить накладные и подготовить терминал к приёмке.');
      const sprintPath = '/api/boards/' + board.id + '/sprints';
      const scheduled = responseFor(member, 'POST', sprintPath);
      await planning.getByRole('button', {name: 'Создать спринт'}).click();
      const sprint = await body<Sprint>(await scheduled, 201);
      for (const issue of [complete, pending, secret])
        await member.getByRole('checkbox', {name: 'Выбрать ' + issue.key, exact: true}).check();
      await member.locator('.backlog-selection').getByRole('button', {name: 'Переместить', exact: true}).click();
      const move = member.getByRole('dialog', {name: 'Перемещение задач'});
      await move.getByLabel('Куда переместить').selectOption({label: sprintName});
      const moved = responseFor(member, 'POST', '/api/boards/' + board.id + '/move');
      await move.getByRole('button', {name: 'Переместить', exact: true}).click();
      await body(await moved, 200);
      const group = member.locator('.backlog-group').filter({hasText: sprintName});
      await expect(group).toContainText('Оценка: 21');
      await capture(member, '11-planned-sprint');
      await group.getByRole('button', {name: 'Начать спринт'}).click();
      const activation = member.getByRole('dialog', {name: 'Начать спринт'});
      await expect(activation.getByLabel('Название спринта')).toHaveValue(sprintName);
      const duration = activation.getByLabel('Длительность');
      const startDate = activation.getByLabel('Дата начала');
      const endDate = activation.getByLabel('Дата окончания');
      await duration.selectOption('3');
      const pastDate = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
      const plannedStart = pastDate(-2);
      const plannedEnd = pastDate(21);
      const ruDate = (value: string) => value.split('-').reverse().join('.');
      await startDate.fill(ruDate(plannedStart));
      await expect(endDate).toHaveValue(ruDate(pastDate(18)));
      await endDate.fill(ruDate(plannedEnd));
      await expect(duration).toHaveValue('custom');
      await capture(member, '11b-start-sprint', true);
      const started = responseFor(member, 'POST', sprintPath + '/' + sprint.id + '/start');
      await activation.getByRole('button', {name: 'Начать спринт'}).click();
      expect(await body<Sprint>(await started, 200)).toMatchObject({
        status: 'active', startDate: plannedStart, endDate: plannedEnd,
        goal: 'Сверить накладные и подготовить терминал к приёмке.',
      });
      return {board, sprint};
    });
    const boardUrl = path + '/boards?board=' + board.id;
    const boardApi = '/api/boards/' + board.id;
    await test.step('На доске перетаскивание открывает общий экран перехода', async () => {
      await member.goto(boardUrl);
      await viewer.goto(boardUrl);
      const source = member.locator('.board-card[aria-label="' + complete.key + '"]');
      await expect(source).toBeVisible();
      await expect(viewer.locator('.board-card[aria-label="' + complete.key + '"]')).toBeVisible();
      await expectConcealed(viewer, path + '/boards', hidden);
      await expect(member.locator('.board-view-points')).toHaveText('Баллы: 21');
      await expect(viewer.locator('.board-view-points')).toHaveText('Баллы: 8');
      await capture(viewer, '12-active-board-observer', true);
      const doneColumn = board.columns.find(({statusIds}) => statusIds.includes(done.id))!;
      const destination = member.getByRole('group', {name: doneColumn.name, exact: true});
      const competingCard = member.locator('.board-card[aria-label="' + pending.key + '"]');
      await competingCard.scrollIntoViewIfNeeded();
      const opened = responseFor(member, 'POST', boardApi + '/move');
      await competingCard.dragTo(destination, {sourcePosition: {x: 16, y: 12}, targetPosition: {x: 20, y: 15}});
      const required = await body<{error: {details: {field: string}}}>(await opened, 422);
      const transferFieldId = required.error.details.field;
      const draft = member.getByRole('dialog', {name: screenName});
      const draftField = draft.getByLabel(new RegExp(fieldName));
      await draftField.fill('Сохранить черновик сверки северного склада');
      const working = board.statuses.find(({category}) => category === 'in_progress')!;
      await body(await page.request.patch('/api/issues/' + pending.key, {headers, data: {statusId: working.id}}), 200);
      const conflicted = responseFor(member, 'POST', boardApi + '/move');
      await draft.getByRole('button', {name: done.name, exact: true}).click();
      await body(await conflicted, 409);
      await expect(draft.getByRole('alert')).toContainText('Карточку уже переместили');
      await expect(draft.getByRole('alert')).toContainText(working.name);
      await expect(draftField).toHaveText('Сохранить черновик сверки северного склада');
      await capture(member, '12b-transition-conflict', true);
      const retried = responseFor(member, 'POST', boardApi + '/move');
      await draft.getByRole('button', {name: done.name, exact: true}).click();
      await body(await retried, 200);
      await expect(draft).toBeHidden();
      const reconciled = await body<Issue>(await member.request.get('/api/issues/' + pending.key), 200);
      // The field keeps the default visual editor, so the retried move stores the kept draft as a document.
      expect(reconciled.extensions?.customFields).toEqual({[transferFieldId]: {type: 'doc', version: 1, content: [
        {type: 'paragraph', content: [{type: 'text', text: 'Сохранить черновик сверки северного склада'}]},
      ]}});
      await body(await page.request.patch('/api/issues/' + pending.key, {headers, data: {
        statusId: working.id, extensions: {customFields: {[transferFieldId]: null}},
      }}), 200);
      // Drop next to the board the member sees: rank anchors taken before the reopened card arrives are stale (409).
      const workingColumn = board.columns.find(({statusIds}) => statusIds.includes(working.id))!;
      await expect(member.getByRole('group', {name: workingColumn.name, exact: true})
        .locator('.board-card[aria-label="' + pending.key + '"]')).toBeVisible();
      await source.scrollIntoViewIfNeeded();
      const blocked = responseFor(member, 'POST', boardApi + '/move');
      await source.dragTo(destination, {sourcePosition: {x: 16, y: 12}, targetPosition: {x: 20, y: 15}});
      const {error} = await body<{error: {code: string; details: {issueKey: string}}}>(await blocked, 422);
      expect(error).toMatchObject({code: 'WORKFLOW_REQUIRED_FIELD', details: {issueKey: complete.key}});
      const transition = member.getByRole('dialog', {name: screenName});
      await expect.soft(transition).toContainText(complete.key);
      await expect.soft(transition).toContainText(complete.title);
      const field = transition.getByLabel(new RegExp(fieldName));
      await expect(field).toBeEmpty();
      await transition.getByRole('button', {name: done.name, exact: true}).click();
      await expect(field).toBeFocused();
      await field.fill('накладная СТ-284, груз принят');
      await transition.getByLabel('Описание', {exact: true}).fill('Сверено количество мест. @Наблюдающий');
      await transition.getByRole('option', {name: observer.name, exact: true}).click();
      await capture(member, '13-board-transition', true);
      const submitted = responseFor(member, 'POST', boardApi + '/move');
      await transition.getByRole('button', {name: done.name, exact: true}).click();
      await body(await submitted, 200);
      await expect(transition).toBeHidden();
      await expect(destination.locator('.board-card[aria-label="' + complete.key + '"]')).toBeVisible();
      await capture(member, '13b-transition-saved');
      await expectConcealed(viewer, path + '/boards', hidden);
    });
    const q = 'project = ' + project.key + ' AND "' + fieldName + '" ~ "накладная" AND sprint IN openSprints()';
    await test.step('Быстрые фильтры доски используют подсказки TQL и сохраняют выбор в ссылке', async () => {
      const settings = page.getByRole('dialog', {name: 'Настройки доски'});
      const add = settings.getByRole('button', {name: 'Добавить фильтр', exact: true});
      const editors = settings.getByLabel('Запрос TQL', {exact: true});
      const filterNames = settings.getByLabel('Название фильтра', {exact: true});
      const activeSprints = (url: URL) => url.pathname === boardApi + '/sprints' &&
        url.searchParams.get('status') === 'active';
      let resumeSprints!: () => void;
      const sprintsReady = new Promise<void>(resolve => { resumeSprints = resolve; });
      await page.route(activeSprints, async route => {
        await sprintsReady;
        await route.continue();
      });
      try {
        await page.goto(boardUrl);
        await page.getByRole('button', {name: 'Настройки доски', exact: true}).click();
        await add.click();
        await filterNames.first().fill('Открытые спринты');
      } finally {
        resumeSprints();
      }
      await expect(page.locator('.board-sprint-meta')).toContainText(sprintName);
      await expect(filterNames.first()).toHaveValue('Открытые спринты');
      await editors.first().fill('spri');
      const suggestion = settings.getByRole('option', {name: 'sprint', exact: true});
      await expect(suggestion).toBeVisible({timeout: 5_000});
      await capture(page, '13c-quick-filter-editor', true, suggestion);
      await suggestion.click();
      await expect(editors.first()).toHaveValue('sprint ');
      await editors.first().fill('sprint IN openSprints()');
      await add.click();
      await expect(editors).toHaveCount(2);
      await filterNames.last().fill('Задачи с накладной');
      await editors.last().fill('"' + fieldName + '" ~ "накладная"');
      const saved = responseFor(page, 'PATCH', boardApi);
      await settings.getByRole('button', {name: 'Сохранить изменения', exact: true}).click();
      const configured = await body<Board>(await saved, 200);
      expect(configured.quickFilters.map(({name}) => name)).toEqual(['Открытые спринты', 'Задачи с накладной']);
      await viewer.goto(boardUrl);
      const active = viewer.getByRole('button', {name: 'Открытые спринты', exact: true});
      const shipment = viewer.getByRole('button', {name: 'Задачи с накладной', exact: true});
      await active.click();
      await shipment.click();
      await expect.poll(() => new URL(viewer.url()).searchParams.getAll('quickFilterId').sort())
        .toEqual(configured.quickFilters.map(({id}) => id).sort());
      await viewer.reload();
      await expect(active).toHaveAttribute('aria-pressed', 'true');
      await expect(shipment).toHaveAttribute('aria-pressed', 'true');
      await expect(viewer.locator('.board-view-points')).toHaveText('Баллы: 5');
      await expect(viewer.locator('.board-card')).toHaveCount(1);
      await expect(viewer.locator('.board-card').getByText(complete.title, {exact: true})).toBeVisible();
      await expectConcealed(viewer, path + '/boards', hidden);
      await capture(viewer, '13d-quick-filters-active', true);
      await viewer.getByRole('button', {name: 'Сбросить', exact: true}).click();
      await expect(viewer.locator('.board-view-points')).toHaveText('Баллы: 8');
      await expect(active).toHaveAttribute('aria-pressed', 'false');
    });
    await test.step('TQL и общий дашборд учитывают видимость каждого пользователя', async () => {
      const memberResults = await findIssues(member, q, 'member');
      expect(memberResults.items.map(({key}) => key).sort()).toEqual([complete.key, secret.key].sort());
      await expect(member.getByRole('cell', {name: secret.title, exact: true})).toBeVisible();
      await capture(member, '14-tql-member', true);
      const viewerResults = await findIssues(viewer, q, 'observer');
      expect(viewerResults.items.map(({key}) => key)).toEqual([complete.key]);
      await expect(viewer.getByRole('link', {name: complete.title, exact: true})).toBeVisible();
      await expectConcealed(viewer, '/search', hidden);
      await capture(viewer, '15-tql-observer');
      const filter = await saveFilter(member, project.id);
      const dashboard = await createDashboard(member, project.id, filter);
      await expect(member.getByRole('cell', {name: secret.title, exact: true})).toBeVisible();
      await capture(member, '17-dashboard-member', true);
      const dashboardPath = '/dashboards/' + dashboard.id;
      await viewer.goto(dashboardPath);
      await expect(viewer.getByRole('cell', {name: complete.title, exact: true})).toBeVisible();
      await expectConcealed(viewer, dashboardPath, hidden);
      const data = await body<DashboardData>(await viewer.request.get('/api' + dashboardPath + '/data'), 200);
      expect(data.widgets[0]?.rows).toHaveLength(1);
      await capture(viewer, '18-dashboard-observer', true);
    });
    await test.step('Упомянутая участница получает уведомление и видит старт спринта', async () => {
      const trigger = viewer.getByRole('button', {name: 'Уведомления', exact: true});
      await trigger.click();
      const panel = viewer.getByRole('region', {name: 'Уведомления', exact: true});
      const mention = panel.locator('.notification-item').filter({hasText: complete.title});
      await expect(mention).toContainText('Упоминание');
      await expect(panel.getByText('Спринт начался', {exact: true})).toBeVisible();
      const notifications = await body<ResultPage<Notification>>(await viewer.request.get('/api/notifications'), 200);
      expect(notifications.items.some(item => item.issue?.key === complete.key &&
        item.changes.some(change => change.kind === 'mentioned'))).toBe(true);
      expect(notifications.items.some(item => hidden.some(issue => item.issue?.key === issue.key))).toBe(false);
      for (const issue of hidden) await expect(panel.getByText(issue.title, {exact: true})).toHaveCount(0);
      await capture(viewer, '19-mention-notification', true);
      await trigger.click();
    });
    await test.step('Закрытие спринта и точные значения burndown и velocity', async () => {
      const nextSprint = 'Поставки для нового терминала и контрольная приёмка оборудования северного склада в декабре';
      await body(await member.request.post(boardApi + '/sprints', {headers, data: {name: nextSprint}}), 201);
      await member.goto(boardUrl + '&view=backlog');
      await member.getByRole('button', {name: 'Завершить спринт', exact: true}).click();
      const closing = member.getByRole('dialog', {name: 'Завершить спринт'});
      await expect(closing).toContainText(sprintName);
      const next = closing.getByRole('combobox', {name: 'Перенести незавершённые задачи'});
      await next.selectOption({label: nextSprint});
      expect.soft(await next.evaluate(node => Number.parseFloat(getComputedStyle(node).paddingInlineEnd))).toBeGreaterThanOrEqual(28);
      await member.setViewportSize({width: 390, height: 844});
      const dialogBox = (await closing.boundingBox())!;
      const selectBox = (await next.boundingBox())!;
      expect.soft(selectBox.x - dialogBox.x).toBeGreaterThanOrEqual(12);
      expect.soft(dialogBox.x + dialogBox.width - selectBox.x - selectBox.width).toBeGreaterThanOrEqual(12);
      await capture(member, '20-complete-sprint', true);
      await next.selectOption('');
      const closed = responseFor(member, 'POST', boardApi + '/sprints/' + sprint.id + '/complete');
      await closing.getByRole('button', {name: 'Завершить спринт', exact: true}).click();
      expect((await body<Sprint>(await closed, 200)).status).toBe('completed');
      await expect(closing).toBeHidden();
      await viewer.bringToFront();
      await expect(viewer.getByText('Нет данных по выбранному фильтру')).toBeVisible();
      await capture(viewer, '20b-dashboard-after-completion');
      const reportsPath = path + '/reports';
      const baseReport = reportsPath + '?board=' + board.id + '&sprint=' + sprint.id;
      for (const [tab, view, committed, remaining] of [[member, 'member', 21, 16], [viewer, 'observer', 8, 3]] as const) {
        await tab.goto(baseReport);
        const burndown = tab.getByRole('region', {name: 'Диаграмма сгорания', exact: true});
        await expect(burndown.getByRole('img')).toBeVisible();
        const plot = await body<BurndownReport>(await tab.request.get(
          boardApi + '/reports?kind=burndown&unit=points&sprintId=' + sprint.id,
        ), 200);
        const observations = plot.points.filter(({remaining}) => remaining !== null);
        expect(observations[0]?.remaining).toBe(committed);
        expect(observations.at(-1)?.remaining).toBe(remaining);
        await capture(tab, '21-burndown-' + view, true);
        await burndown.getByRole('button', {name: 'Таблица', exact: true}).click();
        const points = burndown.locator('tbody tr').filter({hasNot: tab.locator('td:nth-child(2)').getByText('—', {exact: true})});
        await expect(points.first().locator('td').nth(1)).toHaveText(String(committed));
        await expect(points.last().locator('td').nth(1)).toHaveText(String(remaining));
        await tab.getByRole('link', {name: 'Диаграмма скорости', exact: true}).click();
        const velocity = tab.getByRole('region', {name: 'Диаграмма скорости', exact: true});
        await velocity.getByRole('button', {name: 'Таблица', exact: true}).click();
        const row = velocity.getByRole('row').filter({hasText: sprintName});
        await expect(row.getByRole('cell')).toHaveText([sprintName, String(committed), '5']);
        const result = await body<VelocityReport>(await tab.request.get(boardApi + '/reports?kind=velocity'), 200);
        expect(result.points).toEqual([{sprintId: sprint.id, name: sprint.name, committed, completed: 5}]);
        await capture(tab, '22-velocity-' + view, true);
      }
      await viewer.goto(baseReport + '&kind=sprint');
      await expect(viewer.getByRole('region', {name: 'Отчёт спринта'}).getByText(complete.title, {exact: true})).toBeVisible();
      await expectConcealed(viewer, reportsPath, hidden);
      const sprintReport = await body<SprintReport>(
        await viewer.request.get(boardApi + '/reports?kind=sprint&sprintId=' + sprint.id), 200,
      );
      expect(sprintReport.totals).toEqual({committed: 8, completed: 5, incomplete: 3, removed: 0});
      await capture(viewer, '23-sprint-report-observer');
      await viewer.getByRole('button', {name: 'Уведомления', exact: true}).click();
      await expect(viewer.getByRole('region', {name: 'Уведомления', exact: true})
        .getByText('Спринт завершён', {exact: true})).toBeVisible();
      await capture(viewer, '24-sprint-completed-notification');
    });
    expect(errors).toEqual([]);
  } finally {
    await memberContext.close();
    await viewerContext.close();
  }
});
