import type {APIResponse, Locator, Page} from '@playwright/test';
import {expect, projectKey, signIn, test, uniqueTag} from './fixtures';
import {captureScreen} from './screen-audit';

test.use({locale: 'ru-RU', actionTimeout: 10_000});

async function checked<T>(response: APIResponse, status: number): Promise<T> {
  const text = await response.text();
  expect(response.status(), text).toBe(status);
  return JSON.parse(text) as T;
}

async function screens(page: Page, name: string, target?: Locator) {
  const variants = await captureScreen(page, 'teams-hierarchy', name, ['light', 'dark'],
    target && (() => target.scrollIntoViewIfNeeded()));
  for (const [variant, finding] of Object.entries(variants))
    expect(finding.truncated, name + ' ' + variant).toEqual([]);
}

test('employee directory and team profile support keyboard creation and membership changes', async ({page, baseURL, administrator}) => {
  test.setTimeout(150_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const headers = await signIn(page.request, administrator, baseURL!);
  await page.goto('/projects');
  await page.getByRole('link', {name: 'Люди и команды', exact: true}).click();
  await expect(page.getByRole('heading', {name: 'Люди и команды'})).toBeVisible();
  await page.getByRole('link', {name: 'Люди', exact: true}).click();
  await page.getByRole('searchbox', {name: 'Поиск людей'}).fill(administrator.name);
  const results = page.locator('.teams-records > li');
  await expect(results).toHaveCount(1);
  await expect(results.first()).toHaveText(new RegExp(administrator.name));
  await screens(page, 'people');
  await page.getByRole('link', {name: 'Команды', exact: true}).click();
  const create = page.getByRole('button', {name: 'Создать команду', exact: true});
  await create.press('Enter');
  const dialog = page.getByRole('dialog', {name: 'Создать команду'});
  const name = dialog.getByLabel('Название', {exact: true});
  await expect(name).toBeFocused();
  await dialog.press('Escape');
  await expect(create).toBeFocused();
  await create.press('Enter');
  const team = 'Служба доставки ' + uniqueTag();
  await name.fill(team);
  await dialog.getByLabel('Описание', {exact: true}).fill('Курьерские маршруты и выдача заказов через партнёрские пункты.');
  await screens(page, 'team-create');
  await dialog.getByRole('button', {name: 'Создать команду', exact: true}).click();
  await expect(page.getByRole('heading', {name: team})).toBeVisible();
  await page.getByRole('button', {name: 'Добавить участника', exact: true}).click();
  const add = page.getByRole('dialog', {name: 'Добавить участника'});
  const [resultsForName] = await Promise.all([
    page.waitForResponse(response => {
      const {pathname,searchParams} = new URL(response.url());
      return pathname === '/api/teams/people' && searchParams.get('q') === 'Пример Владельца';
    }),
    add.getByRole('searchbox', {name: 'Поиск людей'}).fill('Пример Владельца'),
  ]);
  expect(resultsForName.ok()).toBe(true);
  const candidate = add.getByRole('button', {name: 'Пример Владельца', exact: true});
  await expect(candidate).toBeVisible();
  await screens(page, 'team-add-member', candidate);
  await candidate.click();
  await expect(add).toHaveCount(0);
  await expect(page.getByRole('button', {name: 'Убрать участника «Пример Владельца»'})).toBeVisible();
  await screens(page, 'team-profile');
  await page.getByRole('button', {name: 'Убрать участника «Пример Владельца»'}).click();
  await expect(page.getByRole('button', {name: 'Убрать участника «Пример Владельца»'})).toHaveCount(0);
  await page.getByRole('button', {name: 'Изменить команду'}).click();
  const editor = page.getByRole('dialog', {name: 'Изменить команду'});
  await editor.getByLabel('Участие', {exact: true}).selectOption('open');
  await screens(page, 'team-edit');
  await editor.getByRole('button', {name: 'Сохранить', exact: true}).click();
  await expect(page.getByText('Открытое', {exact: true})).toBeVisible();
  await page.getByRole('link', {name: 'Все команды'}).click();
  await page.getByRole('searchbox', {name: 'Поиск команд'}).fill(team);
  await expect(page.getByRole('link', {name: team})).toBeVisible();
  await screens(page, 'team-directory');
  await page.getByRole('link', {name: team, exact: true}).click();
  await page.getByRole('button', {name: 'Удалить команду'}).click();
  const archive = page.getByRole('dialog', {name: `Удалить команду «${team}»?`});
  await screens(page, 'team-delete');
  await archive.getByRole('button', {name: 'Удалить команду'}).click();
  await expect(page).toHaveURL(/\/teams$/);
  await page.getByRole('searchbox', {name: 'Поиск команд'}).fill(team);
  await expect(page.getByRole('heading', {name: 'Ничего не найдено'})).toBeVisible();
  await checked(await page.request.patch('/api/profile', {headers, data: {
    name: administrator.name, language: 'en', theme: 'system',
  }}), 200);
  await page.reload();
  await expect(page.getByRole('heading', {name: 'People and teams'})).toBeVisible();
  expect(errors).toEqual([]);
});

test('administration sidebar opens hierarchy and saves a custom level', async ({page, baseURL, administrator}) => {
  test.setTimeout(150_000);
  const headers = await signIn(page.request, administrator, baseURL!);
  const project = await checked<{id: string}>(await page.request.post('/api/projects', {
    headers, data: {key: projectKey('HRC'), name: 'Сортировочный терминал'},
  }), 201);
  const suffix = uniqueTag();
  const typeName = 'Сверка заказов ' + suffix;
  const type = await checked<{id: string}>(await page.request.post('/api/admin/issue-config/types', {
    headers, data: {name: typeName, level: 'standard'},
  }), 201);
  const path = '/api/projects/' + project.id;
  const config = await checked<{
    types: {id: string; level: string}[]; typeSchemes: {id: string; defaultId: string; memberIds: string[]}[];
    typeSchemeId: string; prioritySchemeId: string;
  }>(await page.request.get(path + '/issue-config'), 200);
  const previous = config.typeSchemes.find(scheme => scheme.id === config.typeSchemeId)!;
  const epicType = config.types.find(candidate => candidate.level === 'epic')!.id;
  const scheme = await checked<{id: string}>(await page.request.post('/api/admin/issue-config/type-schemes', {
    headers, data: {name: 'Схема сортировки ' + suffix, defaultId: previous.defaultId, memberIds: [...new Set([...previous.memberIds, type.id])]},
  }), 201);
  await checked(await page.request.put(path + '/issue-config', {
    headers, data: {typeSchemeId: scheme.id, prioritySchemeId: config.prioritySchemeId},
  }), 200);
  const epic = await checked<{id: string}>(await page.request.post(path + '/issues', {
    headers, data: {title: 'Перераспределить потоки', typeId: epicType},
  }), 201);
  const child = await checked<{id: string; key: string}>(await page.request.post(path + '/issues', {
    headers, data: {title: 'Проверить маршрут выдачи', typeId: type.id, parentId: epic.id},
  }), 201);
  const subtask = await checked<{key: string}>(await page.request.post(path + '/issues', {
    headers, data: {title: 'Проверить адрес терминала', typeId: config.types.find(candidate => candidate.level === 'subtask')!.id, parentId: child.id},
  }), 201);
  const replacementParent = await checked<{id: string}>(await page.request.post(path + '/issues', {
    headers, data: {title: 'Подготовить сводку по терминалам'},
  }), 201);
  await page.goto('/projects');
  const admin = page.getByRole('navigation', {name: 'Администрирование'});
  await admin.getByRole('link', {name: 'Иерархия задач', exact: true}).click();
  await expect(page.getByRole('heading', {name: 'Иерархия задач', exact: true})).toBeVisible();
  const create = page.getByRole('button', {name: 'Добавить уровень'});
  await create.press('Enter');
  const name = page.getByLabel('Название уровня 2', {exact: true});
  await expect(name).toBeFocused();
  await name.fill('Инициатива доставки');
  await screens(page, 'hierarchy');
  await page.getByRole('button', {name: 'Сохранить', exact: true}).click();
  await expect(page.getByText('Изменения сохранены', {exact: true})).toBeVisible();
  await page.reload();
  await expect(name).toHaveValue('Инициатива доставки');
  await page.getByLabel('Перенести тип на уровень 2', {exact: true}).selectOption({label: typeName});
  const save = page.getByRole('button', {name: 'Сохранить', exact: true});
  const confirm = page.getByRole('dialog', {name: 'Применить изменение иерархии?'});
  await save.click();
  const required = page.getByRole('alert').filter({hasText: 'Перенесите подзадачи к подходящим родителям (1)'});
  await expect(required).toBeFocused();
  await expect(confirm).toHaveCount(0);
  await screens(page, 'hierarchy-required-parents', required);
  await checked(await page.request.patch('/api/issues/' + subtask.key, {
    headers, data: {parentId: replacementParent.id},
  }), 200);
  await save.click();
  await expect(confirm.getByText('Для применения настроек требуется снять связи с родителем (1).', {exact: false})).toBeVisible();
  await screens(page, 'hierarchy-confirm');
  await confirm.press('Escape');
  await expect(save).toBeFocused();
  await save.click();
  await confirm.getByRole('button', {name: 'Применить изменения'}).click();
  await expect(page.getByText('Иерархия обновлена', {exact: true})).toBeVisible();
  await expect(page.locator('[data-level="2"]').getByText(typeName, {exact: true})).toBeVisible();
  const after = await checked<{parentId: string | null}>(await page.request.get('/api/issues/' + child.key), 200);
  expect(after.parentId).toBeNull();
  await screens(page, 'hierarchy-updated');

  const other = await checked<{id: string}>(await page.request.post('/api/projects', {
    headers, data: {key: projectKey('DCK'), name: 'Пункты выдачи'},
  }), 201);
  const remoteEpic = await checked<{id: string; key: string}>(await page.request.post('/api/projects/' + other.id + '/issues', {
    headers, data: {title: 'Обновить пункты выдачи', typeId: epicType},
  }), 201);
  await page.goto('/browse/' + remoteEpic.key);
  const fields = page.getByRole('region', {name: 'Поля задачи'});
  await fields.getByRole('button', {name: 'Изменить поле «Родитель»'}).press('Enter');
  const parent = fields.getByRole('searchbox', {name: 'Родитель'});
  await expect(parent).toBeFocused();
  await parent.fill(child.key);
  const matching = fields.getByRole('button', {name: new RegExp(child.key)});
  await expect(matching).toBeVisible();
  await screens(page, 'hierarchy-parent-picker', matching);
  await matching.click();
  await fields.getByRole('button', {name: 'Сохранить', exact: true}).click();
  await fields.getByRole('link', {name: new RegExp(child.key)}).click();
  await expect(page).toHaveURL(new RegExp('/browse/' + child.key));
  const linkedEpic = page.getByRole('main').getByRole('link', {name: new RegExp(remoteEpic.key)});
  await expect(linkedEpic).toBeVisible();
  await screens(page, 'hierarchy-cross-project-child', linkedEpic);
});

test('Team field can be set and cleared on an issue', async ({page, baseURL, administrator}) => {
  test.setTimeout(150_000);
  const headers = await signIn(page.request, administrator, baseURL!);
  const teamResponse = await page.request.post('/api/teams', {
    headers, data: {name: 'Диспетчеры ' + uniqueTag()},
  });
  expect(teamResponse.status(), await teamResponse.text()).toBe(201);
  const team = await teamResponse.json() as {id: string; name: string};
  const projectResponse = await page.request.post('/api/projects', {
    headers, data: {key: projectKey('TMS'), name: 'Городская доставка'},
  });
  expect(projectResponse.status(), await projectResponse.text()).toBe(201);
  const {id} = await projectResponse.json() as {id: string};
  const path = '/projects/' + id;
  await page.goto(path + '/issues');
  await page.getByRole('button', {name: 'Создать задачу', exact: true}).click();
  const create = page.getByRole('dialog', {name: 'Создать задачу'});
  await create.getByLabel('Заголовок').fill('Уточнить график вечернего курьера');
  await create.getByRole('button', {name: 'Выбрать команду', exact: true}).press('Enter');
  const search = create.getByRole('searchbox', {name: 'Поиск команд', exact: true});
  await expect(search).toBeFocused();
  const choice = create.getByRole('button', {name: team.name, exact: true});
  await expect(choice).toBeVisible();
  const pausedAt = Date.now();
  await page.clock.install({time: pausedAt - 1000});
  await page.clock.pauseAt(pausedAt);
  await search.fill(team.name);
  await expect(choice, 'the previous team results are hidden during the search debounce').toHaveCount(0);
  const searchComplete = page.waitForResponse(response => {
    const url = new URL(response.url());
    return response.ok() && url.pathname === '/api/teams' && url.searchParams.get('q') === team.name;
  });
  await page.clock.resume();
  await searchComplete;
  await expect(choice).toBeVisible();
  await screens(page, 'issue-team-picker', choice);
  await choice.click();
  await expect(create.getByRole('button', {name: 'Выбрать команду', exact: true})).toBeFocused();
  await screens(page, 'issue-create', create.getByRole('button', {name: 'Выбрать команду', exact: true}));
  const created = page.waitForResponse(res => new URL(res.url()).pathname === '/api' + path + '/issues' &&
    res.request().method() === 'POST');
  await create.getByRole('button', {name: 'Создать задачу', exact: true}).click();
  const response = await created;
  expect(response.status(), await response.text()).toBe(201);
  const issue = await response.json() as {extensions?: {team?: {id: string}}};
  expect(issue.extensions?.team).toMatchObject({id: team.id});
  const fields = page.getByRole('region', {name: 'Поля задачи'});
  await expect(fields.getByRole('link', {name: team.name, exact: true})).toBeVisible();
  await screens(page, 'issue-field', fields.getByRole('link', {name: team.name, exact: true}));
  const deleted = await page.request.delete('/api/teams/' + team.id, {headers});
  expect(deleted.status()).toBe(204);
  await page.reload();
  await expect(fields.getByText('Удалённая команда', {exact: true})).toBeVisible();
  await fields.getByRole('button', {name: 'Изменить поле «Команда»'}).click();
  await fields.getByRole('button', {name: 'Снять назначение команды'}).click();
  await fields.getByRole('button', {name: 'Сохранить', exact: true}).click();
  await expect(fields.getByRole('button', {name: 'Изменить поле «Команда»'})).toBeFocused();
  await expect(fields.getByText('Удалённая команда', {exact: true})).toHaveCount(0);
});
