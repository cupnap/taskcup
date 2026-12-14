import {saveEvidenceScreenshot} from './screenshots';
import type {APIResponse, Locator, Page} from '@playwright/test';
import type {Board, Issue, Project, QuerySavedFilter, Sprint} from '../packages/shared/src';
import {expect, owner, projectKey, signIn, signInOwner, test, uniqueEmail} from './fixtures';

test.use({actionTimeout:12_000});

async function payload<T>(result: APIResponse, status: number): Promise<T> {
  const body = await result.text();
  expect(result.status(), body).toBe(status);
  return (body ? JSON.parse(body) : undefined) as T;
}

async function screenshots(page: Page, name: string, focus?: Locator) {
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: width === 390 ? 844 : 1000});
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({colorScheme:theme, reducedMotion:'reduce'});
      await focus?.scrollIntoViewIfNeeded();
      expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe(theme);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
      const dialog = page.getByRole('dialog').filter({visible:true});
      if (await dialog.count() === 1) {
        const {width: measured, x} = (await dialog.boundingBox())!;
        expect(x).toBeGreaterThanOrEqual(0);
        expect(x + measured).toBeLessThanOrEqual(width + 1);
      }
      await saveEvidenceScreenshot(page, `${name}-ru-${width}-${theme}.png`, {animations:'disabled'});
    }
  }
  await page.setViewportSize({width:1440, height:1000});
  await page.emulateMedia({colorScheme:'light', reducedMotion:'reduce'});
}

test('create and configure a shared cross-project board through the boards directory', async ({page, browser, baseURL}) => {
  test.setTimeout(90_000);
  const {request} = page;
  const headers = await signInOwner(request, baseURL!);
  await payload(await request.patch('/api/profile', {headers, data:{name:owner.name, language:'ru', theme:'system'}}), 200);
  const project = async (prefix: string, name: string) => payload<Project>(await request.post('/api/projects', {
    headers, data:{key:projectKey(prefix), name},
  }), 201);
  const warehouse = await project('WARE', 'Складская логистика');
  const intake = await project('INTK', 'Работа с поставщиками');
  const createIssue = async ({id}: Project, title: string) => payload<Issue>(await request.post('/api/projects/' + id + '/issues', {
    headers, data:{title},
  }), 201);
  const a = await createIssue(warehouse, 'Проверить маркировку поступивших коробок');
  const b = await createIssue(intake, 'Подтвердить маркировку оборудования');
  const outside = await createIssue(intake, 'Обновить список адресов');
  const accessGroupName = 'Контроль отгрузок ' + warehouse.key;
  const group = await payload<{id:string}>(await request.post('/api/permissions/directory/groups', {
    headers, data:{name:accessGroupName},
  }), 201);
  const saved = await payload<QuerySavedFilter>(await request.post('/api/query/filters', {
    headers, data:{name:'Маркировка на двух складах', q:`project IN ("${warehouse.key}", "${intake.key}") AND summary ~ "маркировку"`, share:{kind:'all'}},
  }), 201);

  await page.goto('/boards');
  await expect(page.getByRole('heading', {name:'Доски', exact:true})).toBeVisible();
  await expect(page.getByRole('link', {name:'Все доски', exact:true})).toHaveAttribute('aria-current','page');
  await screenshots(page, 'directory');
  await page.getByRole('button', {name:'Создать доску'}).click();
  const create = page.getByRole('dialog', {name:'Создать доску'});
  await expect(create.getByRole('textbox', {name:'Название доски'})).toBeFocused();
  await create.getByRole('textbox', {name:'Название доски'}).fill('Приёмка и маркировка');
  await create.getByLabel('Тип доски').selectOption('kanban');
  await create.getByLabel('Базовый проект').selectOption(warehouse.id);
  await create.getByLabel('Фильтр доски').selectOption(saved.id);
  await create.getByLabel('Расположение', {exact:true}).selectOption('user');
  await expect(create.getByRole('link', {name:'Открыть фильтр'})).toHaveAttribute('href', '/search/filters/' + saved.id);
  await screenshots(page, 'create');
  await create.getByRole('button', {name:'Создать доску'}).click();
  await expect(page.getByRole('heading', {name:'Приёмка и маркировка', exact:true})).toBeVisible();
  await expect(page.locator('.board-card[aria-label="' + a.key + '"]')).toBeVisible();
  await expect(page.locator('.board-card[aria-label="' + b.key + '"]')).toBeVisible();
  await expect(page.locator('.board-card[aria-label="' + outside.key + '"]')).toHaveCount(0);
  const boardId = new URL(page.url()).pathname.split('/').at(-1)!;
  await screenshots(page, 'multi-project');
  const collaborator = {name:'Пример Участника Доски', email:uniqueEmail('board-worker'), password:'Пароль-Амбар-902'};
  const invite = await payload<{url:string; userId:string}>(await request.post('/api/invites', {
    headers, data:{name:collaborator.name, email:collaborator.email},
  }), 201);
  const scoped = await browser.newContext({baseURL});
  try {
    await payload(await scoped.request.post('/api/invites/accept', {
      headers, data:{token:new URL(invite.url).searchParams.get('token'), password:collaborator.password},
    }), 204);
    await signIn(scoped.request, collaborator, baseURL!);
    for (const [project, role] of [[warehouse, 'viewer'], [intake, 'member']] as const) {
      await payload(await request.post('/api/projects/' + project.id + '/members', {
        headers, data:{userId:invite.userId, role},
      }), 201);
    }
    const viewer = await scoped.newPage();
    await viewer.goto('/boards/' + boardId);
    const readOnly = viewer.locator('.board-card[aria-label="' + a.key + '"]');
    const editable = viewer.locator('.board-card[aria-label="' + b.key + '"]');
    await expect(readOnly).toBeVisible();
    await expect(editable.getByRole('button',{name:'Переместить задачу '+b.key})).toBeVisible();
    await expect(readOnly).toHaveAttribute('draggable','false');
    await expect(readOnly.getByRole('button',{name:'Переместить задачу '+a.key})).toHaveCount(0);
    await expect(readOnly.getByRole('checkbox')).toHaveCount(0);
    await editable.getByRole('checkbox').check();
    const bulk = viewer.getByRole('button', {name:/^(Массовые операции|Bulk operations)$/});
    await expect(bulk).toBeVisible();

    const scrum = await payload<Board>(await request.post('/api/projects/' + warehouse.id + '/boards', {
      headers, data:{name:'Очередь маркировки', kind:'scrum', filterId:saved.id},
    }), 201);
    await viewer.goto('/boards/' + scrum.id + '?view=backlog');
    const readOnlyRow = viewer.locator('.backlog-row').filter({has:viewer.getByRole('link', {name:new RegExp(a.key)})});
    const editableRow = viewer.locator('.backlog-row').filter({has:viewer.getByRole('link', {name:new RegExp(b.key)})});
    await expect(readOnlyRow).toBeVisible();
    await editableRow.getByRole('checkbox').check();
    await expect(readOnlyRow.getByRole('checkbox')).toHaveCount(0);
    await expect(bulk).toBeVisible();
  } finally {
    await scoped.close();
  }

  await page.getByRole('button', {name:'Настройки доски', exact:true}).click();
  const settings = page.getByRole('dialog', {name:'Настройки доски'});
  await expect(settings.getByRole('heading', {name:'Администраторы доски'})).toBeVisible();
  await expect(settings.getByLabel('Фильтр доски')).toHaveValue(saved.id);
  await expect(settings.getByLabel('Расположение', {exact:true})).toHaveValue('user');
  await settings.getByRole('combobox', {name:'Группа', exact:true}).selectOption(group.id);
  await settings.getByRole('button', {name:'Добавить', exact:true}).last().click();
  await expect(settings.getByRole('button', {name:`Убрать «${accessGroupName}» из администраторов`})).toBeVisible();
  await screenshots(page, 'configuration');
  await screenshots(page, 'administrators', settings.getByRole('combobox', {name:'Группа', exact:true}));
  await settings.getByLabel('Расположение', {exact:true}).selectOption('project');
  await settings.getByLabel('Проект расположения').selectOption(intake.id);
  await settings.getByRole('button', {name:'Сохранить изменения', exact:true}).click();
  await expect(settings).toHaveCount(0);
  const changed = await payload<Board>(await request.get('/api/boards/' + boardId), 200);
  expect(changed.administratorGroupIds).toEqual([group.id]);
  await page.goto('/projects/' + intake.id + '/settings/boards');
  await expect(page.getByRole('navigation', {name:'Настройки проекта'}).getByRole('link', {name:'Доски проекта'})).toHaveAttribute('aria-current','page');
  // The sidebar also lists recent boards; the settings page owns the link under test.
  await expect(page.getByRole('main').getByRole('link', {name:'Приёмка и маркировка', exact:true})).toHaveAttribute('href', '/boards/' + boardId);
  await screenshots(page, 'project-settings');
  await payload(await request.delete('/api/query/filters/' + saved.id, {headers}), 204);
  await page.goto('/boards/' + boardId);
  await expect(page.getByRole('heading', {name:'Фильтр удалён', exact:true})).toBeVisible();
  await screenshots(page, 'repair');
  await page.getByRole('button', {name:'Настройки доски', exact:true}).click();
  await expect(settings.getByRole('button', {name:'Сохранить изменения', exact:true})).toBeDisabled();
  await settings.getByLabel('Фильтр доски').selectOption('');
  await settings.getByRole('button', {name:'Сохранить изменения', exact:true}).click();
  await expect(settings).toHaveCount(0);
  await expect(page.locator('.board-card[aria-label="' + a.key + '"]')).toBeVisible();
  await expect(page.locator('.board-card[aria-label="' + b.key + '"]')).toHaveCount(0);
  await page.goto('/projects/' + intake.id + '/settings/boards');
  await page.getByRole('button', {name:'Настроить доску «Приёмка и маркировка»'}).click();
  await settings.getByRole('button', {name:'Удалить доску'}).click();
  const remove = page.getByRole('dialog', {name:'Удалить доску'});
  await expect(remove.getByRole('button', {name:'Отмена'})).toBeFocused();
  await screenshots(page, 'delete-board');
  await remove.getByRole('button', {name:'Удалить доску'}).click();
  await expect(page.getByRole('link', {name:'Приёмка и маркировка', exact:true})).toHaveCount(0);
  expect((await request.get('/api/boards/' + boardId)).status()).toBe(404);
});

test('parallel Sprint selector and sprint deletion are available through the board and its backlog', async ({page, baseURL}) => {
  test.setTimeout(90_000);
  const {request} = page;
  const headers = await signInOwner(request, baseURL!);
  await payload(await request.patch('/api/profile', {headers, data:{name:owner.name, language:'ru', theme:'system'}}), 200);
  const project = await payload<Project>(await request.post('/api/projects', {
    headers, data:{key:projectKey('TEAM'), name:'Команда обработки возвратов'},
  }), 201);
  const board = await payload<Board>(await request.post('/api/projects/' + project.id + '/boards', {
    headers, data:{kind:'scrum', name:'Циклы обработки возвратов'},
  }), 201);
  const route = '/api/boards/' + board.id;
  const setting = '/api/admin/boards/settings';
  const initial = await payload<{parallelSprints:boolean}>(await request.get(setting), 200);
  try {
    await page.goto('/admin/boards/settings');
    await expect(page.getByRole('heading', {name:'Доски и спринты'})).toBeVisible();
    const toggle = page.getByRole('checkbox', {name:'Параллельные спринты'});
    await expect(toggle).toBeVisible();
    if (!(await toggle.isChecked())) {
      await toggle.check();
      await page.getByRole('button', {name:'Сохранить изменения', exact:true}).click();
      await expect(page.getByRole('status').filter({hasText:'Настройки сохранены.'})).toBeVisible();
    }
    await screenshots(page, 'site-settings');
    const make = async (name: string) => payload<Sprint>(await request.post(route + '/sprints', {headers, data:{name}}), 201);
    const first = await make('Приёмка возвратов в цехе');
    const second = await make('Проверка оборудования в цехе');
    const planned = await payload<Issue>(await request.post('/api/projects/' + project.id + '/issues', {
      headers, data:{title:'Проверить исправность термоконтейнеров', extensions:{storyPoints:5}},
    }), 201);
    await payload(await request.post(route + '/move', {headers, data:{version:board.version, issueIds:[planned.id], sprintId:second.id}}), 200);
    await payload(await request.post(route + '/sprints/' + first.id + '/start', {headers}), 200);
    await payload(await request.post(route + '/sprints/' + second.id + '/start', {headers}), 200);
    await make('Инвентаризация термоконтейнеров');
    await page.goto('/boards/' + board.id);
    const sprint = page.getByLabel('Активный спринт', {exact:true});
    await sprint.selectOption(second.id);
    await expect(page).toHaveURL(new RegExp('sprint=' + second.id));
    await page.getByRole('button', {name:'Аналитика спринта'}).click();
    await expect(page.getByText('Обязательство на начало')).toBeVisible();
    await screenshots(page, 'insights');
    await screenshots(page, 'parallel');
    await page.getByRole('link', {name:'Бэклог', exact:true}).first().click();
    await page.getByRole('button', {name:'Аналитика спринта'}).click();
    await expect(page.getByText('Обязательство на начало')).toBeVisible();
    await expect(page.getByRole('button', {name:'Приёмка возвратов в цехе', exact:true})).toBeVisible();
    await expect(page.getByRole('button', {name:'Проверка оборудования в цехе', exact:true})).toBeVisible();
    await expect(page.getByRole('button', {name:'Начать спринт', exact:true})).toBeEnabled();
    await page.getByRole('button', {name:'Удалить спринт «Инвентаризация термоконтейнеров»'}).click();
    const deleteSprint = page.getByRole('dialog', {name:'Удалить спринт', exact:true});
    await screenshots(page, 'delete-sprint');
    await deleteSprint.getByRole('button', {name:'Удалить спринт', exact:true}).click();
    await expect(page.getByRole('button', {name:'Инвентаризация термоконтейнеров', exact:true})).toHaveCount(0);
    await payload(await request.post(route + '/sprints/' + first.id + '/complete', {headers, data:{nextSprintId:null}}), 200);
    await page.reload();
    await page.getByText('Завершённые спринты', {exact:true}).click();
    const removeCompleted = page.getByRole('button', {name:'Удалить спринт «Приёмка возвратов в цехе»'});
    await expect(removeCompleted).toBeVisible();
    await screenshots(page, 'completed-sprints', removeCompleted);
    await removeCompleted.click();
    await deleteSprint.getByRole('button', {name:'Удалить спринт', exact:true}).click();
    await expect(removeCompleted).toHaveCount(0);
  } finally {
    await payload(await request.patch(setting, {headers, data:initial}), 200);
  }
});
test('board grouping, WIP settings and wallboard controls work together', async ({page, baseURL}) => {
  test.setTimeout(90_000);
  const headers = await signInOwner(page.request, baseURL!);
  await page.request.patch('/api/profile', {headers, data:{name:owner.name, language:'ru', theme:'system'}});
  const created = await page.request.post('/api/projects', {headers, data:{key:projectKey('PSEV'), name:'Доставка на склад'}});
  expect(created.status()).toBe(201);
  const project = await created.json() as Project;
  const response = await page.request.post('/api/projects/' + project.id + '/boards', {headers, data:{name:'Доставка', kind:'kanban'}});
  expect(response.status()).toBe(201);
  const board = await response.json() as Board;
  const issueResponse = await page.request.post('/api/projects/' + project.id + '/issues', {headers, data:{title:'Сверить накладные склада'}});
  expect(issueResponse.status()).toBe(201);
  const issue = await issueResponse.json() as Issue;
  await page.goto('/boards/' + board.id);
  await expect(page.locator('.board-card[aria-label="' + issue.key + '"]')).toBeVisible();
  await page.getByRole('button', {name:'Настройки доски'}).click();
  const settings = page.getByRole('dialog', {name:'Настройки доски'});
  await settings.getByLabel('Дорожки').selectOption('priority');
  await settings.getByLabel('Минимум WIP').first().fill('2');
  await settings.getByLabel('Скрывать старые завершённые задачи').fill('30');
  await screenshots(page, 'settings');
  await settings.getByRole('button', {name:'Сохранить изменения'}).click();
  await expect(settings).toHaveCount(0);
  const lane = page.locator('.board-lane-toggle').first();
  await expect(lane).toHaveAttribute('aria-expanded', 'true');
  await lane.click();
  await expect(lane).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('.board-card[aria-label="' + issue.key + '"]')).toHaveCount(0);
  await lane.click();
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height:width === 390 ? 844 : 1000});
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({colorScheme:theme, reducedMotion:'reduce'});
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
      await saveEvidenceScreenshot(page, `board-ru-${width}-${theme}.png`, {animations:'disabled'});
    }
  }
  await page.getByRole('button', {name:'На весь экран'}).click();
  await expect(page.getByRole('button', {name:'Выйти из полноэкранного режима'})).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', {name:'На весь экран'})).toBeVisible();
});
