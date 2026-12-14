import {saveEvidenceScreenshot} from './screenshots';
import type {APIRequestContext, APIResponse, Page} from '@playwright/test';
import {join} from 'node:path';
import type {Board, Issue, IssueOptions, Project, Sprint, TimelineSettings} from '../packages/shared/src';
import {expect, projectEvents, projectKey, signIn, test, uniqueEmail} from './fixtures';
import {captureScreen} from './screen-audit';

test.use({locale: 'ru-RU'});

async function payload<T>(result: Promise<Pick<APIResponse, 'text' | 'status'>>, status: number): Promise<T> {
  const response = await result;
  const body = await response.text();
  expect(response.status(), body).toBe(status);
  return (body ? JSON.parse(body) : undefined) as T;
}
const relativeDate = (offset: number) => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
};
const projectPath = (project: Project) => '/projects/' + project.id;
const issuePath = (issue: Issue) => '/api/issues/' + issue.key;
const rowFor = (page: Page, issue: Issue) => page.locator('.timeline-plot-row[data-issue-key="' + issue.key + '"]');

function plan(request: APIRequestContext, headers: Record<string,string>) {
  return (name: string) => payload<Project>(request.post('/api/projects', {
    headers, data: {key: projectKey('RV'), name},
  }), 201);
}

async function shareAsProjectAdmin(request: APIRequestContext, headers: Record<string,string>, second: Page, paths: string[]) {
  const user = await payload<{id:string}>(second.request.get('/api/profile'), 200);
  for (const path of paths) await payload(request.post('/api' + path + '/members', {headers,
    data: {userId: user.id, role: 'admin'},
  }), 201);
}

async function signInPlanner(inviter: APIRequestContext, guest: APIRequestContext, headers: Record<string,string>, baseURL: string) {
  const account = {name: 'Сменный мастер', email: uniqueEmail('timeline-planner'), password: 'Приёмка-Смены-826!'};
  const {url} = await payload<{url:string}>(inviter.post('/api/invites', {
    headers, data: {name: account.name, email: account.email},
  }), 201);
  await payload(guest.post('/api/invites/accept', {
    headers, data: {token: new URL(url).searchParams.get('token'), password: account.password},
  }), 204);
  return signIn(guest, account, baseURL);
}

async function beginSchedule(page: Page, issue: Issue, period: string) {
  const plot = rowFor(page, issue);
  await expect(plot).toHaveAttribute('data-due-date', period);
  const bar = plot.locator('.timeline-schedule-bar');
  await bar.scrollIntoViewIfNeeded();
  const bounds = (await bar.boundingBox())!;
  const x = bounds.x + bounds.width / 2;
  const y = bounds.y + bounds.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  return {x,y};
}

async function schedule(page: Page, issue: Issue, period: string, movement: number) {
  const {x,y} = await beginSchedule(page, issue, period);
  await page.mouse.move(x + movement, y, {steps: 4});
  await page.mouse.up();
}

async function holdDateWrite(page: Page, issue: Issue) {
  let release!: () => void;
  const held = new Promise<void>(resolve => {release = resolve;});
  let received!: (value: unknown) => void;
  const arrived = new Promise(resolve => {received = resolve;});
  await page.route('**' + issuePath(issue), async route => {
    if (route.request().method() !== 'PATCH') return route.continue();
    received(route.request().postDataJSON());
    await held;
    await route.continue();
  });
  return {arrived, release};
}

test('Review: a delayed drag cannot overwrite dates saved from another session', async ({page, browser, administrator, baseURL}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const project = await plan(page.request, headers)('Сверка дат двух смен');
  const path = projectPath(project);
  const issue = await payload<Issue>(page.request.post('/api' + path + '/issues', {
    headers, data: {title: 'Передать журнал сменному мастеру', dueDate: relativeDate(7), extensions: {startDate: relativeDate(0)}},
  }), 201);
  const secondContext = await browser.newContext({baseURL});
  try {
    const second = await secondContext.newPage();
    await signInPlanner(page.request, second.request, headers, baseURL!);
    await shareAsProjectAdmin(page.request, headers, second, [path]);
    await Promise.all([page.goto(path + '/timeline'), second.goto(path + '/timeline')]);
    const delayed = await holdDateWrite(page, issue);
    try {
      await schedule(page, issue, relativeDate(7), -14);
      const delayedPayload = await delayed.arrived;
      const newer = second.waitForResponse(response => response.url().endsWith(issuePath(issue)) && response.request().method() === 'PATCH');
      await schedule(second, issue, relativeDate(7), 14);
      const accepted = await newer;
      expect(accepted.status()).toBe(200);
      const older = page.waitForResponse(response => response.url().endsWith(issuePath(issue)) && response.request().method() === 'PATCH');
      delayed.release();
      const result = await older;
      const current = await payload<Issue>(second.request.get(issuePath(issue)), 200);
      expect(result.status()).toBe(409);
      expect(delayedPayload).toMatchObject({expected: {projectId: project.id, version: issue.version}});
      expect(accepted.request().postDataJSON()).toMatchObject({expected: {projectId: project.id, version: issue.version}});
      expect(current.extensions?.startDate).toBe(relativeDate(2));
      expect(current.dueDate).toBe(relativeDate(9));
    } finally {
      delayed.release();
    }
  } finally {
    await secondContext.close();
  }
});

test('A drag keeps the issue version from pointer down when new dates arrive during the gesture', async ({page, administrator, baseURL}) => {
  const {request} = page;
  const headers = await signIn(request, administrator, baseURL!);
  const project = await plan(request, headers)('График выхода приёмочной смены');
  const path = projectPath(project);
  const issue = await payload<Issue>(request.post('/api' + path + '/issues', {
    headers, data:{title:'Выдать сменные терминалы',dueDate:relativeDate(7),extensions:{startDate:relativeDate(0)}},
  }), 201);
  const events = await projectEvents(page, path + '/timeline');
  const {x,y} = await beginSchedule(page, issue, relativeDate(7));
  const written = await payload<Issue>(request.patch(issuePath(issue), {headers,data:{dueDate:relativeDate(9)}}), 200);
  await events.delivered('issue.updated', [issue.id]);
  await expect(rowFor(page, issue)).toHaveAttribute('data-due-date', written.dueDate!);
  const outcome = page.waitForResponse(result => result.url().endsWith(issuePath(issue)) && result.request().method() === 'PATCH');
  await page.mouse.move(x - 14, y, {steps:4});
  await page.mouse.up();
  const rejected = await outcome;
  expect(rejected.status()).toBe(409);
  expect(rejected.request().postDataJSON()).toMatchObject({expected:{projectId:project.id,version:issue.version}});
  const after = await payload<Issue>(request.get(issuePath(issue)), 200);
  expect(after.dueDate).toBe(written.dueDate);
});

test('Review: an in-flight drag is bound to the Timeline project when the issue moves', async ({page, browser, administrator, baseURL}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const createProject = plan(page.request, headers);
  const project = await createProject('Исходный склад');
  const destination = await createProject('Склад назначения');
  const path = projectPath(project);
  const issue = await payload<Issue>(page.request.post('/api' + path + '/issues', {
    headers, data: {title: 'Согласовать поставку на вечер', dueDate: relativeDate(7), extensions: {startDate: relativeDate(0)}},
  }), 201);
  const secondContext = await browser.newContext({baseURL});
  try {
    const second = await secondContext.newPage();
    const plannerHeaders = await signInPlanner(page.request, second.request, headers, baseURL!);
    await shareAsProjectAdmin(page.request, headers, second, [path, projectPath(destination)]);
    await projectEvents(page, path + '/timeline');
    const options = await payload<IssueOptions>(second.request.get('/api' + projectPath(destination) + '/issue-options'), 200);
    const delayed = await holdDateWrite(page, issue);
    try {
      await schedule(page, issue, relativeDate(7), -14);
      const delayedPayload = await delayed.arrived;
      const moved = await payload<Issue>(second.request.post(issuePath(issue) + '/move', {headers: plannerHeaders,
        data: {projectId: destination.id, typeId: options.types.find(type => type.isDefault)!.id}}), 200);
      await expect(rowFor(page, issue)).toHaveCount(0);
      const oldResponse = page.waitForResponse(response => response.url().endsWith(issuePath(issue)) && response.request().method() === 'PATCH');
      delayed.release();
      const result = await oldResponse;
      const current = await payload<Issue>(second.request.get(issuePath(moved)), 200);
      expect([409, 404]).toContain(result.status());
      expect(delayedPayload).toMatchObject({expected: {projectId: project.id, version: issue.version}});
      expect(current.extensions?.startDate).toBe(relativeDate(0));
      expect(current.dueDate).toBe(relativeDate(7));
    } finally {
      delayed.release();
    }
  } finally {
    await secondContext.close();
  }
});

test('Review: keyboard focus on a genuine short schedule bar stays inside the visible chart at 390 px', async ({page, administrator, baseURL}) => {
  await page.setViewportSize({width: 390, height: 900});
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const headers = await signIn(page.request, administrator, baseURL!);
  await payload(page.request.patch('/api/profile', {headers, data: {name: administrator.name, language: 'ru', theme:'dark'}}), 200);
  const project = await plan(page.request, headers)('Приёмка оборудования склада');
  const path = projectPath(project);
  const issue = await payload<Issue>(page.request.post('/api' + path + '/issues', {headers, data: {
    title: 'Проверить однодневную поставку', dueDate: relativeDate(23), extensions: {startDate: relativeDate(23)},
  }}), 201);
  await page.goto(path + '/timeline');
  const gantt = page.getByRole('region', {name:'Диаграмма сроков'});
  await expect(gantt).toBeVisible();
  const bar = page.getByRole('button', {name:'Изменить даты ' + issue.key, exact:true});
  await expect(bar).toBeVisible();
  await gantt.focus();
  for (let i = 0; i < 4 && !(await bar.evaluate(el => el === document.activeElement)); i++) await page.keyboard.press('Tab');
  await expect(bar).toBeFocused();
  const bounds = await bar.evaluate(el => {
    const bar = el.getBoundingClientRect();
    const fixed = document.querySelector('.timeline-frozen')!.getBoundingClientRect();
    const chart = document.querySelector('.timeline-gantt')!.getBoundingClientRect();
    return {left: bar.left, right: bar.right, visibleLeft: fixed.right, visibleRight: chart.right};
  });
  await saveEvidenceScreenshot(page, 'timeline-keyboard-390-dark.png');
  await bar.press('Enter');
  const dialog = page.getByRole('dialog', {name:'Сроки задачи ' + issue.key, exact:true});
  await expect(dialog.getByLabel('Дата начала', {exact:true})).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(bar).toBeFocused();
  expect(errors).toEqual([]);
  expect(bounds.left).toBeGreaterThanOrEqual(bounds.visibleLeft);
  expect(bounds.right).toBeLessThanOrEqual(bounds.visibleRight);
});

test('Review: inline creation lets the user complete required create-screen fields', async ({page, administrator, baseURL}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  await payload(page.request.patch('/api/profile', {headers, data: {name: administrator.name, language: 'ru', theme:'system'}}), 200);
  const project = await plan(page.request, headers)('Склад с обязательным сроком');
  const path = projectPath(project);
  const entry = (kind: string, data: Record<string, unknown>) =>
    payload<{id:string}>(page.request.post('/api/admin/screens/' + kind, {headers, data: {description: '', ...data}}), 201);
  const screen = await entry('screens', {name: project.key + ' · Приёмка', required: ['dueDate'],
    tabs: [{id: crypto.randomUUID(), name:'Планирование', fields: ['title','dueDate']}]});
  const ops = await entry('screen-schemes', {name: project.key + ' · Операции', defaultScreenId: screen.id});
  const scheme = await entry('type-screen-schemes', {name: project.key + ' · Типы', defaultSchemeId: ops.id, mappings: []});
  await payload(page.request.put('/api' + path + '/screens/scheme', {headers, data: {schemeId: scheme.id, version:0}}), 200);
  await page.goto(path + '/timeline');
  const title = page.getByLabel('Название эпика', {exact:true});
  const draft = 'Разгрузить контейнеры у северной рампы';
  await title.fill(draft);
  await title.press('Enter');
  const dialog = page.getByRole('dialog', {name:'Создать задачу',exact:true});
  const dueDate = dialog.getByLabel('Срок', {exact:true});
  await expect(dueDate).toBeVisible();
  await expect(dialog.getByLabel('Заголовок', {exact:true})).toHaveValue(draft);
  await captureScreen(page, 'timeline', 'create-with-required-fields');
  await dueDate.fill(relativeDate(5).split('-').reverse().join('.'));
  const created = page.waitForResponse(result => result.url().endsWith('/api' + path + '/issues') && result.status() === 201);
  await dialog.getByRole('button', {name:'Создать задачу',exact:true}).click();
  const issue = await payload<Issue>(created, 201);
  expect(issue.title).toBe(draft);
  expect(issue.dueDate).toBe(relativeDate(5));
  expect(issue.type.epic).toBe(true);
  await expect(dialog).toHaveCount(0);
  await expect(rowFor(page, issue)).toBeVisible();
});

test('Review: changing period preserves timeline rows and their hierarchy after pagination', async ({page, administrator, baseURL}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  await payload(page.request.patch('/api/profile', {headers, data: {name: administrator.name, language: 'ru', theme:'system'}}), 200);
  const project = await plan(page.request, headers)('График поставок по двум периодам');
  const path = projectPath(project);
  const options = await payload<IssueOptions>(page.request.get('/api' + path + '/issue-options'), 200);
  const add = (data: Record<string, unknown>) => payload<Issue>(page.request.post('/api' + path + '/issues', {headers, data}), 201);
  const epic = await add({title: 'Оснастить северную рампу', typeId: options.types.find(type => type.epic)!.id, dueDate: relativeDate(7)});
  const child = await add({title: 'Проверить размеры ворот', parentId: epic.id, dueDate: relativeDate(5)});
  const titles = Array.from({length: 52}, (_, index) => 'Проверить партию крепежа № ' + (index + 101));
  for (const batch of [titles.slice(0, 49), titles.slice(49)])
    await payload(page.request.post('/api' + path + '/issue-ops/bulk-create', {headers, data: {titles:batch}}), 201);
  await payload(page.request.post('/api' + path + '/versions', {
    headers, data:{name:'Зимняя отгрузка', releaseDate:relativeDate(120)},
  }), 201);
  await page.goto(path + '/timeline');
  const row = page.locator('.timeline-issue-row[data-issue-key="' + epic.key + '"]');
  const more = page.getByRole('button', {name:'Показать ещё', exact:true});
  await expect(more).toBeVisible();
  await expect(row).toHaveCount(0);
  await more.click();
  await expect(row.getByRole('button', {name:'Свернуть ' + epic.key})).toBeVisible();
  await expect(rowFor(page, child)).toBeVisible();
  await expect(page.locator('.timeline-release-marker')).toHaveCount(0);
  await page.getByRole('button', {name:'Следующий период',exact:true}).click();
  await expect(page.locator('.timeline-release-marker')).toHaveCount(1);
  await expect(row.getByRole('button', {name:'Свернуть ' + epic.key})).toBeVisible();
  await expect(rowFor(page, child)).toBeVisible();
  await row.getByRole('button', {name:'Свернуть ' + epic.key}).press('Enter');
  await page.getByRole('button', {name:'Кварталы',exact:true}).click();
  await expect(page.getByRole('button', {name:'Кварталы',exact:true})).toHaveAttribute('aria-pressed', 'true');
  await expect(row.getByRole('button', {name:'Развернуть ' + epic.key})).toBeVisible();
  await expect(rowFor(page, child)).toHaveCount(0);
});

test('Timeline settings are applied through project navigation and child schedules', async ({page, administrator, baseURL}) => {
  const {request} = page;
  const headers = await signIn(request, administrator, baseURL!);
  await payload(request.patch('/api/profile', {headers, data:{name:administrator.name,language:'ru',theme:'system'}}), 200);
  const project = await plan(request, headers)('Планирование отгрузки оборудования');
  const path = projectPath(project);
  const issue = await payload<Issue>(request.post('/api' + path + '/issues', {
    headers, data:{title:'Проверить пломбы на контейнерах',dueDate:relativeDate(9),extensions:{startDate:relativeDate(0)}},
  }), 201);
  const {items:[boardSummary]} = await payload<{items:{id:string}[]}>(request.get('/api' + path + '/boards'), 200);
  const boardPath = '/api/boards/' + boardSummary!.id;
  const board = await payload<Board>(request.get(boardPath), 200);
  const sprint = await payload<Sprint>(request.post(boardPath + '/sprints', {
    headers, data:{name:'Вторая смена',startDate:relativeDate(3),endDate:relativeDate(10)},
  }), 201);
  await payload(request.post(boardPath + '/move', {
    headers,data:{version:board.version, issueIds:[issue.id], sprintId:sprint.id},
  }), 200);
  await payload(request.post('/api' + path + '/versions', {
    headers, data:{name:'Поздний выпуск', releaseDate:relativeDate(120)},
  }), 201);
  await page.goto(path + '/settings');
  const tab = page.getByRole('navigation', {name:'Навигация проекта',exact:true});
  const timelineLink = tab.getByRole('link', {name:'Таймлайн',exact:true});
  const settingsLink = page.getByRole('navigation', {name:'Настройки проекта',exact:true})
    .getByRole('link', {name:'Настройки таймлайна',exact:true});
  await settingsLink.press('Enter');
  await expect(settingsLink).toHaveAttribute('aria-current', 'page');
  const title = page.getByRole('heading', {name:'Настройки таймлайна',exact:true});
  await expect(title).toBeVisible();
  await expect(tab.getByRole('link', {name:'Настройки таймлайна',exact:true})).toHaveCount(0);
  const scheduling = page.getByLabel('Планирование дочерних задач', {exact:true});
  await expect(scheduling).toHaveValue('dates');
  await captureScreen(page, 'timeline', 'settings');

  const save = async (expected: Partial<TimelineSettings>) => {
    const request = page.waitForResponse(response => response.url().endsWith('/api' + path + '/timeline/settings') &&
      response.request().method() === 'PUT');
    await page.getByRole('button', {name:'Сохранить',exact:true}).click();
    expect(await payload<TimelineSettings>(request, 200)).toMatchObject(expected);
  };
  const timelineFeature = page.getByRole('switch', {name:'Таймлайн',exact:true});
  const saveFeatures = async (features: Project['features']) => {
    const request = page.waitForResponse(response => response.url().endsWith('/api' + path) && response.request().method() === 'PATCH');
    await page.getByRole('button', {name:'Сохранить изменения',exact:true}).click();
    expect((await payload<Project>(request, 200)).features).toEqual(features);
  };
  await page.goto(path + '/settings/features');
  await expect(timelineFeature).toBeChecked();
  await timelineFeature.uncheck();
  await saveFeatures({timeline:false});
  await expect(timelineLink).toHaveCount(0);
  await page.goto(path + '/timeline');
  await expect(page.getByRole('alert').filter({hasText:'Запись не найдена или недоступна.'})).toBeVisible();
  await captureScreen(page, 'timeline', 'disabled');

  await page.goto(path + '/settings/features');
  await expect(timelineFeature).not.toBeChecked();
  await timelineFeature.check();
  await saveFeatures({timeline:true});
  await page.goto(path + '/settings/timeline');
  await scheduling.selectOption('off');
  await save({childScheduling:'off'});
  await timelineLink.click();
  const row = rowFor(page, issue);
  await expect(row).toBeVisible();
  await expect(row.getByRole('button', {name:new RegExp(issue.key)})).toHaveCount(0);
  await expect(row.locator('.timeline-schedule-bar')).toHaveCount(0);

  await page.goto(path + '/settings/timeline');
  await scheduling.selectOption('sprints');
  await save({childScheduling:'sprints'});
  await timelineLink.click();
  await expect(row).toHaveAttribute('data-start-date', sprint.startDate!);
  await expect(row).toHaveAttribute('data-due-date', sprint.endDate!);
  await expect(page.locator('.timeline-sprint-bar')).toHaveCount(1);
  await page.getByRole('button', {name:'Следующий период',exact:true}).press('Enter');
  await expect(page.locator('.timeline-release-marker')).toHaveCount(1);
  await expect(page.locator('.timeline-sprint-bar')).toHaveCount(0);
  await expect(row).toHaveAttribute('data-start-date', sprint.startDate!);
  await expect(row).toHaveAttribute('data-due-date', sprint.endDate!);
});

test('Review: print renders the Timeline sheet as a landscape document', async ({page, administrator, baseURL}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const project = await plan(page.request, headers)('Печатный график работы рампы');
  const path = projectPath(project);
  await payload(page.request.post('/api' + path + '/issues', {headers, data: {
    title: 'Приёмка крепежа и стеллажей', dueDate: relativeDate(5), extensions: {startDate: relativeDate(1)},
  }}), 201);
  await page.goto(path + '/timeline');
  await page.evaluate(() => {window.print = () => {document.documentElement.dataset.reviewPrinting = 'yes';};});
  await page.locator('.timeline-export-actions button').nth(1).click();
  await expect(page.locator('html')).toHaveAttribute('data-review-printing', 'yes');
  await page.emulateMedia({media:'print'});
  await expect(page.locator('.timeline-print-sheet img')).toBeVisible();
  const root = process.env.EVIDENCE_DIR;
  const pdf = await page.pdf({...(root && {path:join(root, 'timeline-review-print.pdf')}), preferCSSPageSize:true});
  expect(pdf.subarray(0, 4).toString()).toBe('%PDF');
});
