import { type Locator, type Page } from '@playwright/test';
import { expect, projectEvents, projectKey, signIn, test } from './fixtures';
import {openProjectSection} from './project-navigation';
import { captureScreen } from './screen-audit';

test.use({locale: 'ru-RU'});

async function openProject(page: Page, baseURL: string, administrator: Parameters<typeof signIn>[1]) {
  const headers = await signIn(page.request, administrator, baseURL);
  await expect(await page.request.patch('/api/profile', {headers, data: {
    name: administrator.name, language: 'ru', theme: 'system',
  }})).toBeOK();
  const project = await page.request.post('/api/projects', {
    headers, data: {key: projectKey('REL'), name: 'Доставка на северный терминал'},
  });
  expect(project.status(), await project.text()).toBe(201);
  const {id} = await project.json() as {id: string};
  await page.goto('/projects/' + id);
  await openProjectSection(page, 'Релизы');
  await expect(page.getByRole('heading', {name: 'Релизы', exact: true})).toBeVisible();
  return {id, headers};
}

async function capture(page: Page, name: string, beforeCapture?: () => Promise<void>) {
  await captureScreen(page, 'releases', name, undefined, beforeCapture);
}

async function createVersion(page: Page, name: string, dates?: {start: string; release: string; description: string}) {
  const open = page.getByRole('button', {name: 'Создать версию', exact: true});
  await open.focus();
  await open.press('Enter');
  const dialog = page.getByRole('dialog', {name: 'Создать версию'});
  const input = dialog.getByLabel('Название', {exact: true});
  await expect(input).toBeFocused();
  await input.fill(name);
  if (dates) {
    await dialog.getByLabel('Дата начала').fill(dates.start);
    await dialog.getByLabel('Дата выпуска').fill(dates.release);
    await dialog.getByLabel('Описание').fill(dates.description);
    await capture(page, 'create');
  }
  await dialog.getByRole('button', {name: 'Создать версию', exact: true}).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('link', {name, exact: true})).toBeVisible();
}

async function openVersionAction(page: Page, version: string, action: string) {
  await page.getByLabel('Действия с версией ' + version, {exact: true}).click();
  await page.getByRole('button', {name: action, exact: true}).click();
  const dialog = page.getByRole('dialog', {name: action, exact: true});
  await expect(dialog).toBeVisible();
  return dialog;
}

async function chooseVersion(picker: Locator, field: string, version: string) {
  await picker.getByRole('button', {name: field, exact: true}).click();
  const search = picker.getByRole('searchbox', {name: 'Поиск версий', exact: true});
  await expect(search).toBeFocused();
  await search.fill(version);
  const choice = picker.getByRole('checkbox', {name: new RegExp(version)});
  await expect(choice).toBeVisible();
  await choice.check();
  await search.press('Escape');
}

test('release dates use the Russian keyboard calendar', async ({page, baseURL, administrator}) => {
  const {id} = await openProject(page, baseURL!, administrator);
  await page.getByRole('button', {name: 'Создать версию', exact: true}).click();
  const dialog = page.getByRole('dialog', {name: 'Создать версию'});
  const start = dialog.getByLabel('Дата начала');
  const release = dialog.getByLabel('Дата выпуска');
  await expect(start).toHaveAttribute('placeholder', 'ДД.ММ.ГГГГ');
  await expect(dialog.locator('input[type=date]')).toHaveCount(0);
  await dialog.getByLabel('Название').fill('Маршруты весенней доставки');
  await start.fill('01.04.2027');
  const openCalendar = dialog.getByRole('button', {name: 'Открыть календарь'}).first();
  await openCalendar.press('Enter');
  const calendar = page.getByRole('dialog', {name: 'Календарь', exact: true});
  const startDay = calendar.getByRole('button', {name: /, 1 апреля 2027/});
  await expect(startDay).toBeFocused();
  await capture(page, 'date-calendar');
  await page.keyboard.press('Escape');
  await expect(calendar).toBeHidden();
  await expect(openCalendar).toBeFocused();
  await openCalendar.press('Enter');
  await startDay.press('ArrowRight');
  await expect(calendar.getByRole('button', {name: /, 2 апреля 2027/})).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(start).toHaveValue('02.04.2027');
  await release.fill('31.04.2027');
  await release.press('Tab');
  await expect(release).toHaveAttribute('aria-invalid', 'true');
  await release.fill('05.04.2027');
  await dialog.getByRole('button', {name: 'Создать версию', exact: true}).click();
  await expect(dialog).toBeHidden();
  const result = await page.request.get('/api/projects/' + id + '/versions');
  await expect(result).toBeOK();
  expect((await result.json()).items[0]).toMatchObject({startDate: '2027-04-02', releaseDate: '2027-04-05'});
});

test('a version can be moved while a live update reloads the list', async ({page, baseURL, administrator}) => {
  const {id, headers} = await openProject(page, baseURL!, administrator);
  const live = await projectEvents(page, '/projects/' + id + '/releases');
  const create = (name: string) => page.request.post('/api/projects/' + id + '/versions', {headers, data: {name}});
  for (const name of ['Осенняя навигация', 'Зимний причал']) expect((await create(name)).status()).toBe(201);
  const table = page.getByRole('table', {name: 'Релизы'});
  const rows = table.locator('tbody tr[data-version]');
  await expect(rows).toHaveCount(2);
  const last = (await rows.nth(1).getByRole('link').first().textContent())!;

  let release!: () => void;
  const reloaded = new Promise<void>(resolve => { release = resolve; });
  let reloading!: () => void;
  const started = new Promise<void>(resolve => { reloading = resolve; });
  await page.route(url => url.pathname === '/api/projects/' + id + '/versions', async route => {
    if (route.request().method() === 'GET') { reloading(); await reloaded; }
    await route.continue();
  });
  expect((await create('Весенний ледоход')).status()).toBe(201);
  await live.delivered('releases.changed', ['"operation":"create"']);
  await started;
  const moved = page.waitForRequest(request => request.method() === 'PUT' && request.url().endsWith('/position'));
  const up = table.getByRole('button', {name: 'Поднять «' + last + '»'});
  await up.press('Enter');
  await moved;
  release();
  await expect(rows).toHaveCount(3);
  await expect.poll(async () => (await rows.getByRole('link').allTextContents()).indexOf(last)).toBeLessThan(2);
  await expect(up).toBeFocused();
});

test('project releases create, assign and publish a version from the workspace', async ({page, baseURL, administrator}) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const {id, headers} = await openProject(page, baseURL!, administrator);
  const live = await projectEvents(page, '/projects/' + id + '/releases');
  const initial = 'Приёмка терминала';
  const target = 'Следующее окно поставки';
  const task = 'Сверить накладные северного терминала';
  await expect(page.getByRole('heading', {name: 'Версий пока нет'})).toBeVisible();
  await capture(page, 'empty');
  await createVersion(page, initial, {
    start: '2024-01-01', release: '2024-01-05', description: 'Сверка отгрузок и запуск электронных накладных.',
  });
  await createVersion(page, target);
  const table = page.getByRole('table', {name: 'Релизы'});
  const initialRow = table.getByRole('row').filter({has: page.getByRole('link', {name: initial, exact: true})});
  const targetRow = table.getByRole('row').filter({has: page.getByRole('link', {name: target, exact: true})});
  await expect(initialRow.getByText('Срок прошёл')).toBeVisible();
  await initialRow.getByRole('button', {name: 'Поднять «' + initial + '»'}).press('Enter');
  await expect(table.getByRole('row').nth(1)).toContainText(initial);
  await expect(initialRow.getByRole('button', {name: 'Опустить «' + initial + '»'})).toBeFocused();
  await live.delivered('releases.changed', ['"operation":"reorder"']);
  await page.reload();
  await expect(table.getByRole('row').nth(1)).toContainText(initial);
  await targetRow.locator('[draggable=true]').dragTo(initialRow, {targetPosition:{x:16,y:8}});
  await expect(table.getByRole('row').nth(1)).toContainText(target);
  await page.getByRole('searchbox', {name: 'Поиск версий', exact: true}).fill(initial);
  await expect(table.getByRole('link', {name: target, exact: true})).toHaveCount(0);
  await page.getByRole('searchbox', {name: 'Поиск версий', exact: true}).clear();
  await expect(targetRow).toBeVisible();
  await capture(page, 'list');

  await page.locator('main').dispatchEvent('keydown', {code: 'KeyC', key: 'с', bubbles: true});
  const issueForm = page.getByRole('dialog', {name: 'Создать задачу'});
  await issueForm.getByLabel('Проект', {exact: true}).selectOption(id);
  await issueForm.getByLabel('Заголовок').fill(task);
  await issueForm.getByLabel('Срок', {exact: true}).fill('2027-01-25');
  await chooseVersion(issueForm, 'Версии исправления', initial);
  await chooseVersion(issueForm, 'Затронутые версии', target);
  const createIssue = issueForm.getByRole('button', {name: 'Создать задачу', exact: true});
  await capture(page, 'issue-create-version-fields', () => createIssue.scrollIntoViewIfNeeded());
  await createIssue.click();
  await expect(page.getByRole('heading', {name: task})).toBeVisible();
  await expect(page.getByRole('link', {name: initial, exact: true})).toBeVisible();
  await expect(page.getByRole('link', {name: target, exact: true})).toBeVisible();
  const issuePath = new URL(page.url()).pathname;

  const affected = page.locator('.issue-detail-row').filter({has: page.getByText('Затронутые версии', {exact: true})});
  const editAffected = affected.getByRole('button', {name: /Затронутые версии/});
  await editAffected.press('Enter');
  await expect(affected.getByRole('button', {name: 'Затронутые версии', exact: true})).toBeFocused();
  await chooseVersion(affected, 'Затронутые версии', initial);
  await affected.getByRole('button', {name: 'Сохранить', exact: true}).click();
  await expect(affected.getByRole('link', {name: initial, exact: true})).toBeVisible();
  await expect(editAffected).toBeFocused();
  await capture(page, 'issue-version-fields');

  await page.getByRole('link', {name: initial, exact: true}).first().click();
  await expect(page.getByRole('heading', {name: initial})).toBeVisible();
  await expect(page.getByRole('link', {name: 'Релизы', exact: true})).toHaveAttribute('aria-current', 'page');
  await expect(page.getByText('Готово 0 из 1', {exact: true})).toBeVisible();
  await expect(page.getByRole('table', {name: 'Задачи версии'}).getByRole('link', {name: new RegExp(task)})).toBeVisible();
  const rename = await openVersionAction(page, initial, 'Редактировать версию');
  await rename.getByLabel('Описание').fill('Электронные накладные и контроль расхождений по сменам.');
  await rename.getByRole('button', {name: 'Сохранить', exact: true}).click();
  await expect(page.getByText('Электронные накладные и контроль расхождений по сменам.', {exact: true})).toBeVisible();

  await page.getByRole('button', {name: 'Настроить согласующих'}).click();
  const approvers = page.getByRole('dialog', {name: 'Настроить согласующих'});
  await approvers.getByRole('button', {name: 'Добавить согласующего'}).click();
  await approvers.getByRole('searchbox', {name: 'Поиск по имени'}).fill(administrator.name.split(' ')[0]!);
  await approvers.getByLabel('Выберите участника проекта').selectOption({label: administrator.name});
  await approvers.getByLabel('Что согласовать').fill('Проверить контрольную накладную');
  await capture(page, 'approvers');
  await approvers.getByRole('button', {name: 'Добавить согласующего'}).click();
  await approvers.getByRole('button', {name: 'Сохранить', exact: true}).click();
  await expect(page.getByText('Ожидает ответа', {exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'Ответить на согласование'}).click();
  const approval = page.getByRole('dialog', {name: 'Ответить на согласование'});
  await approval.getByLabel('Ответить на согласование').selectOption('declined');
  await approval.getByLabel('Причина отклонения').fill('Нужно сверить итоговую сумму.');
  await capture(page, 'approval-response');
  await approval.getByRole('button', {name: 'Сохранить', exact: true}).click();
  await expect(page.getByText('Отклонено', {exact: true})).toBeVisible();
  await expect(page.getByText('Нужно сверить итоговую сумму.', {exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'Ответить на согласование'}).click();
  await approval.getByLabel('Ответить на согласование').selectOption('approved');
  await approval.getByRole('button', {name: 'Сохранить', exact: true}).click();
  await expect(page.getByText('Согласовано', {exact: true})).toBeVisible();
  await capture(page, 'detail');

  await page.getByRole('button', {name: 'Заметки о выпуске'}).click();
  const notes = page.getByRole('dialog', {name: 'Заметки о выпуске'});
  const contents = notes.getByRole('textbox', {name: 'Заметки о выпуске'});
  await expect(contents).toHaveValue(new RegExp(task));
  await notes.getByLabel('Формат заметок').selectOption('html');
  await expect(contents).toHaveValue(new RegExp('<li>.*' + task));
  await capture(page, 'notes');
  const downloadResult = page.waitForEvent('download');
  await notes.getByRole('button', {name: 'Скачать заметки'}).click();
  expect((await downloadResult).suggestedFilename()).toBe('release-notes.html');
  await page.keyboard.press('Escape');
  await expect(notes).toBeHidden();

  await page.getByRole('button', {name: 'Выпустить', exact: true}).click();
  const release = page.getByRole('dialog', {name: 'Выпустить', exact: true});
  await release.getByLabel('Незавершённые задачи').selectOption('move');
  await release.getByRole('button', {name: 'Целевая версия'}).click();
  await release.getByRole('button', {name: new RegExp(target)}).click();
  await capture(page, 'release');
  let resumeStatus!: () => void;
  const holdStatus = new Promise<void>(resolve => {resumeStatus = resolve;});
  await page.route(/\/api\/projects\/[^/]+\/versions\/transfers\/[^/]+$/, async route => {
    await holdStatus;
    await route.continue();
  });
  try {
    const accepted = page.waitForResponse(response =>
      response.url().endsWith('/release') && response.request().method() === 'POST',
    );
    await release.getByRole('button', {name: 'Выпустить', exact: true}).click();
    expect((await accepted).status()).toBe(202);
    await expect(release).toBeHidden();
    const progress = page.getByRole('status').filter({hasText: 'Операция поставлена в очередь.'});
    await expect(progress).toBeFocused();
    await capture(page, 'transfer-progress');
  } finally {
    resumeStatus();
    await page.unrouteAll({behavior: 'wait'});
  }
  await expect(page.getByText('Выпущена', {exact: true})).toBeVisible();
  await expect(page.getByRole('heading', {name: 'Нет задач', exact: true})).toBeVisible();

  const archive = await openVersionAction(page, initial, 'Архивировать');
  await archive.getByRole('button', {name: 'Архивировать', exact: true}).click();
  await expect(page.getByText('В архиве', {exact: true})).toBeVisible();
  const unarchive = await openVersionAction(page, initial, 'Вернуть из архива');
  await unarchive.getByRole('button', {name: 'Вернуть из архива', exact: true}).click();
  await expect(page.getByText('Выпущена', {exact: true})).toBeVisible();
  const unrelease = await openVersionAction(page, initial, 'Отменить выпуск');
  await unrelease.getByRole('button', {name: 'Отменить выпуск', exact: true}).click();
  await expect(page.getByText('Не выпущена', {exact: true})).toBeVisible();

  const merge = await openVersionAction(page, initial, 'Объединить версии');
  await merge.getByRole('button', {name: 'Целевая версия'}).click();
  await merge.getByRole('button', {name: new RegExp(target)}).click();
  await merge.getByRole('button', {name: 'Объединить версии', exact: true}).click();
  await expect(page.getByRole('heading', {name: 'Релизы', exact: true})).toBeVisible();
  await expect(page.getByRole('link', {name: initial, exact: true})).toHaveCount(0);
  await page.goto(issuePath);
  await expect(affected.getByRole('link', {name: target, exact: true})).toHaveCount(1);

  await page.goto('/projects/' + id + '/releases');
  const remove = await openVersionAction(page, target, 'Удалить версию');
  await remove.getByRole('button', {name: 'Удалить версию', exact: true}).click();
  await expect(page.getByRole('heading', {name: 'Версий пока нет'})).toBeVisible();

  await expect(await page.request.patch('/api/profile', {headers, data: {
    name: administrator.name, language: 'en', theme: 'system',
  }})).toBeOK();
  await page.reload();
  await expect(page.getByRole('heading', {name: 'Releases', exact: true})).toBeVisible();
  await expect(page.getByText('No versions yet')).toBeVisible();
  expect(errors).toEqual([]);
});
