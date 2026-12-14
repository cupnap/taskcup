import {saveEvidenceScreenshot} from './screenshots';
import { type Locator, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import type { IssueConfigMigration, WorkflowState } from '../packages/shared/src';
import { expect, owner, projectKey, signInOwner, test, uniqueEmail } from './fixtures';

test.use({locale: 'ru-RU'});

async function capture(page: Page, name: string, target?: Locator) {
  const viewport = page.viewportSize()!;
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: width === 1440 ? 960 : 844});
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({colorScheme, reducedMotion: 'reduce'});
      await page.evaluate(() => document.fonts.ready);
      if (target) {
        await expect(async () => {
          await target.scrollIntoViewIfNeeded({timeout: 1500});
          await expect(target).toBeInViewport({timeout: 1500});
        }).toPass({timeout: 10_000});
      }
      await expect.poll(() => page.evaluate(() => ({
        fits: document.documentElement.scrollWidth <= window.innerWidth,
        theme: getComputedStyle(document.documentElement).colorScheme,
      }))).toEqual({fits: true, theme: colorScheme});
      await saveEvidenceScreenshot(page, `issue-config-${name}-ru-${width}-${colorScheme}.png`, {
        animations: 'disabled', fullPage: name.startsWith('project-')
      });
    }
  }
  await page.setViewportSize(viewport);
  await page.emulateMedia({colorScheme: 'light'});
}

test('catalogues, ordered reusable schemes and project assignment are editable from settings', async ({page, browser, baseURL}) => {
  test.setTimeout(180_000);
  page.setDefaultTimeout(10_000);
  const headers = await signInOwner(page.request, baseURL!);
  expect((await page.request.patch('/api/profile', {
    headers, data: {name: owner.name, language: 'ru', theme: 'system'},
  })).status()).toBe(200);
  const projectResponse = await page.request.post('/api/projects', {
    headers, data: {key: projectKey('DOCK'), name: 'Доставка на северный терминал'},
  });
  expect(projectResponse.status()).toBe(201);
  const {id: projectId} = await projectResponse.json() as {id: string};
  const project = '/projects/' + projectId;
  const issueOptions = '/api' + project + '/issue-options';
  const initialOptions = await (await page.request.get(issueOptions)).json() as {
    types: {id: string; name: string}[]; priorities: {id: string; name: string; isDefault: boolean}[];
  };
  const medium = initialOptions.priorities.find(priority => priority.isDefault)!;
  const issueResponse = await page.request.post('/api' + project + '/issues', {headers, data: {
    title: 'Расхождение в накладной',
    typeId: initialOptions.types.find(type => type.name === 'Баг')!.id, priorityId: medium.id,
  }});
  expect(issueResponse.status()).toBe(201);
  const {key: issueKey, id: issueId} = await issueResponse.json() as {key: string; id: string};

  await page.goto('/browse/' + issueKey);
  await expect(page.getByText('Не решена', {exact: true})).toBeVisible();
  await capture(page, 'unresolved');

  await page.goto('/projects');
  const admin = page.getByRole('navigation', {name: 'Администрирование'});
  const entries = [
    {screen: 'types', title: 'Типы задач', dialog: 'Добавить тип задачи', name: 'Сверка грузовых мест'},
    {screen: 'priorities', title: 'Приоритеты', dialog: 'Добавить приоритет', name: 'До конца смены'},
    {screen: 'resolutions', title: 'Резолюции', dialog: 'Добавить резолюцию', name: 'Подтверждено терминалом'},
    {screen: 'link-types', title: 'Типы связей', dialog: 'Добавить тип связи', name: 'Проверка партии'},
    {screen: 'type-schemes', title: 'Схемы типов задач', dialog: 'Добавить схему типов задач', name: 'Типы задач терминала'},
    {screen: 'priority-schemes', title: 'Схемы приоритетов', dialog: 'Добавить схему приоритетов', name: 'Приоритеты терминала'},
  ] as const;
  const catalogue = '/api/admin/issue-config/';
  const created = new Map<string, string>();
  for (const entry of entries) {
    await admin.getByRole('link', {name: entry.title, exact: true}).click();
    await expect(page.getByRole('heading', {name: entry.title, exact: true})).toBeVisible();
    const add = page.getByRole('button', {name: 'Добавить', exact: true});
    await add.focus();
    await add.press('Enter');
    const editor = page.getByRole('dialog', {name: entry.dialog});
    const name = editor.getByLabel('Название', {exact: true});
    await expect(name).toBeFocused();
    await name.fill(entry.name);
    if (entry.screen === 'types') {
      await editor.getByLabel('Уровень').selectOption('subtask');
      await editor.getByLabel('Значок').selectOption('check-square');
    }
    if (entry.screen === 'priorities') {
      await editor.getByLabel('Цвет', {exact: true}).fill('#AD321D');
      await editor.getByLabel('Позиция').fill('6');
      await editor.getByLabel('Значок').selectOption('flag');
      await editor.getByLabel('По умолчанию', {exact: true}).check();
    }
    if (entry.screen === 'resolutions') await editor.getByLabel('По умолчанию', {exact: true}).check();
    if (entry.screen === 'link-types') {
      await editor.getByLabel('Исходящая связь').fill('Проверяет партию из');
      await editor.getByLabel('Входящая связь').fill('Проверяется задачей');
    }
    if (entry.screen === 'type-schemes') {
      await editor.getByRole('checkbox', {name: 'Сверка грузовых мест', exact: true}).check();
      await editor.getByRole('checkbox', {name: 'Задача', exact: true}).check();
      await editor.getByRole('button', {name: 'Поднять «Задача»'}).press('Enter');
      await editor.getByLabel('По умолчанию', {exact: true}).selectOption({label: 'Задача'});
    }
    if (entry.screen === 'priority-schemes') {
      await editor.getByRole('checkbox', {name: 'До конца смены', exact: true}).check();
      await editor.getByLabel('По умолчанию', {exact: true}).selectOption({label: 'До конца смены'});
    }
    await capture(page, entry.screen + '-editor');
    const saved = page.waitForResponse(response =>
      new URL(response.url()).pathname === catalogue + entry.screen && response.request().method() === 'POST');
    await editor.getByRole('button', {name: 'Сохранить изменения'}).click();
    const savedEntry = await saved;
    expect(savedEntry.status(), await savedEntry.text()).toBe(201);
    created.set(entry.screen, (await savedEntry.json() as {id: string}).id);
    await expect(editor).toHaveCount(0);
    await expect(add).toBeFocused();
    await expect(page.getByRole('row').filter({hasText: entry.name})).toBeVisible();
    await capture(page, entry.screen);
  }

  await admin.getByRole('link', {name: 'Типы связей', exact: true}).click();
  const editLink = page.getByRole('button', {name: 'Изменить «Проверка партии»'});
  await editLink.click();
  const editDialog = page.getByRole('dialog', {name: 'Изменить «Проверка партии»'});
  await editDialog.press('Escape');
  await expect(editDialog).toHaveCount(0);
  await expect(editLink).toBeFocused();
  await editLink.press('Enter');
  await editDialog.getByLabel('Исходящая связь').fill('Проверяет поставку');
  const saveLink = page.waitForResponse(response => response.request().method() === 'PATCH' &&
    new URL(response.url()).pathname === catalogue + 'link-types/' + created.get('link-types'));
  await editDialog.getByRole('button', {name: 'Сохранить изменения'}).click();
  expect((await saveLink).status()).toBe(200);
  await expect(page.getByRole('row').filter({hasText: 'Проверка партии'})).toContainText('Проверяет поставку');
  await page.getByRole('button', {name: 'Удалить «Проверка партии»'}).click();
  const unused = page.getByRole('dialog', {name: 'Удалить запись «Проверка партии»?'});
  await expect(unused.getByText('Затронуто доступных вам задач: 0')).toBeVisible();
  await expect(unused.getByLabel('Замена', {exact: true})).toHaveCount(0);
  await unused.getByRole('button', {name: 'Отмена'}).click();
  const related = await page.request.post('/api' + project + '/issues', {headers, data: {title: 'Сверить путевой лист'}});
  expect(related.status(), await related.text()).toBe(201);
  const {key: relatedKey} = await related.json() as {key: string};
  await page.goto('/browse/' + issueKey);
  await page.getByRole('button', {name: 'Добавить связь', exact: true}).click();
  const linkForm = page.locator('.issue-link-form');
  await linkForm.getByLabel('Тип связи').selectOption({label: 'Проверяет поставку'});
  await linkForm.getByLabel('Связанная задача').fill(relatedKey);
  await linkForm.getByRole('button', {name: new RegExp(relatedKey)}).click();
  await capture(page, 'link-picker', linkForm);
  await linkForm.getByRole('button', {name: 'Добавить связь', exact: true}).click();
  const linked = page.locator('.issue-related-row').filter({hasText: 'Проверяет поставку'});
  await expect(linked.getByRole('link', {name: new RegExp(relatedKey)})).toBeVisible();
  await capture(page, 'link-card', linked);
  await linked.getByRole('button').click();
  await expect(linked).toHaveCount(0);
  const {outwardKey} = await (await page.request.get(catalogue + 'link-types/' + created.get('link-types'))).json() as {outwardKey: string};
  expect((await page.request.post('/api/issues/' + issueKey + '/links', {
    headers, data: {targetKey: relatedKey, type: outwardKey},
  })).status()).toBe(201);
  await page.goto('/admin/issue-config/link-types');

  await page.setViewportSize({width: 390, height: 844});
  const row = page.getByRole('row').filter({hasText: 'Проверка партии'});
  await expect(row).toHaveCSS('display', 'grid');
  await page.getByRole('button', {name: 'Открыть меню'}).click();
  const mobileAdmin = page.getByRole('dialog').getByRole('navigation', {name: 'Администрирование'});
  await mobileAdmin.getByRole('link', {name: 'Резолюции', exact: true}).click();
  await expect(mobileAdmin).not.toBeVisible();
  await page.setViewportSize({width: 1440, height: 960});
  await admin.getByRole('link', {name: 'Типы связей', exact: true}).click();
  await row.getByRole('button', {name: 'Удалить «Проверка партии»'}).click();
  const deleteDialog = page.getByRole('dialog', {name: 'Удалить запись «Проверка партии»?'});
  await expect(deleteDialog.getByRole('button', {name: 'Отмена'})).toBeFocused();
  await expect(deleteDialog.getByText('Затронуто доступных вам задач: 2')).toBeVisible();
  await deleteDialog.getByLabel('Удалить существующие связи этого типа').check();
  await expect(deleteDialog.getByLabel('Замена', {exact: true})).toBeDisabled();
  await capture(page, 'delete-link-type');
  await deleteDialog.getByRole('button', {name: 'Удалить', exact: true}).click();
  await expect(deleteDialog).toHaveCount(0);
  await expect(row).toHaveCount(0);
  await expect(page.getByText('Перенос завершён', {exact: true})).toBeVisible();
  await page.goto('/browse/' + issueKey);
  await expect(linked).toHaveCount(0);
  created.delete('link-types');

  const workflowPath = '/api' + project + '/workflow';
  const {live, version} = await (await page.request.get(workflowPath)).json() as WorkflowState;
  const start = live.statuses.find(status => status.category === 'todo')!;
  const working = live.statuses.find(status => status.category === 'in_progress')!;
  const completed = live.statuses.find(status => status.category === 'done')!;
  live.workflows.push({
    id: randomUUID(),
    name: 'Проверка накладных',
    typeIds: [initialOptions.types.find(type => type.name === 'Задача')!.id],
    initialStatusId: start.id,
    statusIds: [start.id, completed.id],
    transitions: [{from: start.id, to: completed.id, name: 'Подтвердить накладную'}],
  });
  const draft = await page.request.put(workflowPath + '/draft', {headers, data: {version, scheme: live}});
  expect(draft.status(), await draft.text()).toBe(200);
  const published = await page.request.post(workflowPath + '/publish', {
    headers, data: {version: (await draft.json() as WorkflowState).version},
  });
  expect(published.status(), await published.text()).toBe(200);
  expect((await page.request.patch('/api/issues/' + issueKey, {headers, data: {statusId: working.id}})).status()).toBe(200);

  const settings = project + '/settings';
  await page.goto(settings);
  const submenu = page.getByRole('navigation', {name: 'Настройки проекта', exact: true});
  await submenu.getByRole('link', {name: 'Схемы задач'}).click();
  await expect(page).toHaveURL(settings + '/issue-config');
  await expect(page.getByRole('navigation', {name: 'Навигация проекта'}).getByRole('link', {name: 'Схемы задач'}))
    .toHaveCount(0);
  await page.getByLabel('Схема типов задач').selectOption({label: 'Типы задач терминала'});
  await page.getByLabel('Схема приоритетов').selectOption({label: 'Приоритеты терминала'});
  await page.getByLabel('Замена для «Баг»').selectOption({label: 'Задача'});
  await expect(page.getByLabel('Замена для «Эпик»')).toHaveCount(0);
  const state = page.getByLabel('Тип «Баг», статус «' + working.name + '»', {exact: true});
  await expect(state).toHaveValue(start.id);
  await state.selectOption(completed.id);
  await page.getByLabel('Замена для «Средний»').selectOption({label: 'До конца смены'});
  await expect(page.getByText('Затронуто доступных вам задач: 1')).toHaveCount(2);
  await capture(page, 'project-replacements');

  // Hold a running response in the browser to exercise the progress display
  // even when the real worker completes these two moves before the first poll.
  const progressRoute = '**/api/admin/issue-config/migrations/*';
  let simulatedState: IssueConfigMigration['state'] = 'running';
  await page.route(progressRoute, async route => {
    const result = await route.fetch();
    const job = await result.json() as IssueConfigMigration;
    await route.fulfill({response: result, json: {...job, state: simulatedState, processed: 1}});
  });
  await page.getByRole('button', {name: 'Сохранить изменения'}).click();
  const progress = page.getByRole('complementary', {name: 'Перенос данных', exact: true});
  await expect(progress.getByRole('progressbar')).toHaveAttribute('value', '1');
  await expect(progress.getByText('Обработано 1 из 2')).toBeVisible();
  await capture(page, 'project-migration-running', progress);
  simulatedState = 'failed';
  await expect(progress.getByText('Перенос приостановлен', {exact: true})).toBeVisible();
  await capture(page, 'project-migration-paused', progress);
  const retryRoute = '**/api/admin/issue-config/migrations/*/retry';
  await page.route(retryRoute, async route => {
    expect(route.request().method()).toBe('POST');
    await route.fulfill({status: 204});
  });
  await page.unroute(progressRoute);
  await progress.getByRole('button', {name: 'Продолжить перенос'}).click();
  await expect(progress.getByText('Перенос завершён', {exact: true})).toBeVisible();
  await page.unroute(retryRoute);
  await page.reload();
  await expect(progress.getByText('Перенос завершён', {exact: true})).toBeVisible();
  await expect(progress.getByText('Обработано 2 из 2')).toBeVisible();
  await capture(page, 'project-migration-complete', progress);
  await progress.getByRole('button', {name: 'Скрыть'}).press('Enter');
  await expect(progress).toHaveCount(0);
  await expect(page.getByRole('heading', {name: 'Схемы задач', exact: true})).toBeFocused();
  await expect(page.getByLabel('Схема типов задач').locator('option:checked')).toHaveText('Типы задач терминала');
  await expect(page.getByLabel('Схема приоритетов').locator('option:checked')).toHaveText('Приоритеты терминала');
  await capture(page, 'project-schemes');

  const operator = {name: 'Пример Администратора Причала', email: uniqueEmail('dock-admin')};
  const invite = await page.request.post('/api/invites', {headers, data: operator});
  expect(invite.status(), await invite.text()).toBe(201);
  const {url, userId} = await invite.json() as {url: string; userId: string};
  const ordinaryAdmin = await browser.newContext({baseURL, locale: 'ru-RU'});
  try {
    const password = 'Длинный-Пароль-914';
    const token = new URL(url).searchParams.get('token');
    expect((await ordinaryAdmin.request.post('/api/invites/accept', {headers, data: {token, password}})).status()).toBe(204);
    expect((await ordinaryAdmin.request.post('/api/auth/login', {headers, data: {email: operator.email, password}})).status()).toBe(200);
    expect((await page.request.post('/api' + project + '/members', {headers, data: {userId, role: 'admin'}})).status()).toBe(201);
    const operatorPage = await ordinaryAdmin.newPage();
    await operatorPage.goto(settings + '/issue-config');
    await expect(operatorPage.getByText('Схемы меняет системный администратор.')).toBeVisible();
    await expect(operatorPage.getByLabel('Схема типов задач')).toBeDisabled();
    await expect(operatorPage.getByRole('button', {name: 'Сохранить изменения'})).toHaveCount(0);
    await capture(operatorPage, 'project-schemes-read-only');
  } finally {
    await ordinaryAdmin.close();
  }

  const {types, priorities} = await (await page.request.get(issueOptions)).json() as {
    types: {id: string; name: string}[]; priorities: {name: string}[];
  };
  expect(types.map(type => type.name)).toEqual(['Задача', 'Сверка грузовых мест']);
  expect(priorities.map(priority => priority.name)).toEqual(['До конца смены']);
  const issue = await (await page.request.get('/api/issues/' + issueKey)).json();
  expect(issue).toMatchObject({
    type: {name: 'Задача'}, priority: {name: 'До конца смены'}, status: {id: completed.id},
  });
  const subtask = await page.request.post('/api' + project + '/issues', {headers, data: {
    title: 'Сверить пломбы перед выгрузкой',
    typeId: types.find(type => type.name === 'Сверка грузовых мест')!.id, parentId: issueId,
  }});
  expect(subtask.status(), await subtask.text()).toBe(201);
  const child = await subtask.json() as {key: string};
  await page.goto('/browse/' + child.key);
  const priorityImage = page.locator('.issue-priority-icon');
  await expect(priorityImage).toHaveCSS('background-color', 'rgb(173, 50, 29)');
  await expect(priorityImage.locator('path')).toHaveAttribute('d', 'M5 21V4h14l-3 4 3 4H5');
  await expect(page.locator('.issue-detail-row .issue-type path')).toHaveAttribute('d', 'M4 4h16v16H4zM8 12l3 3 5-6');
  await capture(page, 'issue-options');
  await page.goto(settings + '/issue-config');
  expect((await page.request.patch('/api/profile', {
    headers, data: {name: owner.name, language: 'en', theme: 'dark'},
  })).status()).toBe(200);
  await page.reload();
  await expect(page.getByLabel('Issue type scheme')).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

  const settingsPath = '/api' + project + '/issue-config';
  const current = await (await page.request.get(settingsPath)).json() as {
    typeSchemes: {id: string; systemDefault: boolean}[];
    prioritySchemes: {id: string; systemDefault: boolean}[];
  };
  const reset = await page.request.put(settingsPath, {headers, data: {
    typeSchemeId: current.typeSchemes.find(scheme => scheme.systemDefault)!.id,
    prioritySchemeId: current.prioritySchemes.find(scheme => scheme.systemDefault)!.id,
  }});
  expect(reset.status(), await reset.text()).toBe(200);
  expect((await page.request.patch('/api/issues/' + child.key, {headers, data: {
    typeId: initialOptions.types.find(type => type.name === 'Подзадача')!.id,
  }})).status()).toBe(200);
  expect((await page.request.patch('/api/profile', {
    headers, data: {name: owner.name, language: 'ru', theme: 'system'},
  })).status()).toBe(200);
  await page.goto('/admin/issue-config/priorities');
  await page.getByRole('button', {name: 'Удалить «До конца смены»'}).click();
  const priorityDelete = page.getByRole('dialog', {name: 'Удалить запись «До конца смены»?'});
  const deletePriority = priorityDelete.getByRole('button', {name: 'Удалить', exact: true});
  await expect(deletePriority).toBeDisabled();
  await priorityDelete.getByLabel('Замена', {exact: true}).selectOption({label: 'Средний'});
  await capture(page, 'delete-default-priority');
  await deletePriority.click();
  await expect(priorityDelete).toHaveCount(0);
  await expect(page.getByText('Перенос завершён', {exact: true})).toBeVisible();
  await capture(page, 'catalogue-migration-complete', progress);
  created.delete('priorities');
  const replaced = await (await page.request.get('/api/issues/' + relatedKey)).json();
  expect(replaced).toMatchObject({priorityId: medium.id, priority: {name: 'Средний'}});
  const {items: resolutions} = await (await page.request.get(catalogue + 'resolutions')).json() as {
    items: {legacyKey: string | null; name: string; description: string; position: number; version: number; id: string}[];
  };
  const done = resolutions.find(resolution => resolution.legacyKey === 'done')!;
  expect((await page.request.patch(catalogue + 'resolutions/' + done.id, {headers, data: {
    name: done.name, description: done.description, position: done.position, version: done.version, isDefault: true,
  }})).status()).toBe(200);
  for (const [kind, id] of [...created].reverse()) {
    const deleted = await page.request.delete(catalogue + kind + '/' + id, {headers});
    expect(deleted.status(), await deleted.text()).toBe(204);
  }
});
