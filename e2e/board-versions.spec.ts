import type { APIResponse } from '@playwright/test';
import type { Board, Issue, Project, ReleaseVersion } from '../packages/shared/src';
import { expect, projectKey, signIn, test } from './fixtures';
import { captureScreen } from './screen-audit';

test.use({locale: 'ru-RU'});

async function data<T>(result: Promise<APIResponse>, status: number) {
  const response = await result;
  const body = await response.text();
  expect(response.status(), body).toBe(status);
  return (body ? JSON.parse(body) : undefined) as T;
}

test('versions panel filters a backlog, assigns by drag and by keyboard, and ships Kanban Done cards', async ({page, baseURL, administrator}) => {
  const {request} = page;
  const headers = await signIn(request, administrator, baseURL!);
  const project = await data<Project>(request.post('/api/projects', {
    headers, data: {key: projectKey('DOST'), name: 'Платформа доставки'},
  }), 201);
  const path = '/projects/' + project.id;
  const createVersion = (name: string) =>
    data<ReleaseVersion>(request.post('/api' + path + '/versions', {headers, data: {name}}), 201);
  const [delivery, routes] = await Promise.all([createVersion('Сверка накладных 2.4'), createVersion('Маршруты развозки 3.0')]);
  const issue = (title: string, body: object = {}) =>
    data<Issue>(request.post('/api' + path + '/issues', {headers, data: {title, ...body}}), 201);
  const staged = await issue('Сверить тарифы передачи груза', {extensions: {fixVersions: [delivery.id]}});
  const planned = await issue('Отметить региональные окна доставки', {extensions: {fixVersions: [routes.id]}});
  const incoming = await issue('Уточнить состав документов для перевозчика');
  const boards = await data<{items: Board[]}>(request.get('/api' + path + '/boards'), 200);
  const scrum = boards.items.find(({kind}) => kind === 'scrum')!;
  await page.goto(path + '/boards?board=' + scrum.id + '&view=backlog');
  const panel = page.getByRole('complementary', {name: 'Версии', exact: true});
  const target = panel.getByRole('button', {name: /Сверка накладных 2.4/});
  const row = (key: string) => page.locator('.backlog-row').filter({has: page.getByRole('link', {name: new RegExp(key)})});
  await expect(panel).toBeVisible();
  await expect(target).toBeVisible();
  await expect(row(staged.key)).toBeVisible();
  await expect(row(incoming.key)).toBeVisible();
  await captureScreen(page, 'board-releases', 'backlog-versions');

  await panel.getByRole('button', {name: 'Создать версию'}).click();
  const createDialog = page.getByRole('dialog', {name: 'Создать версию'});
  await createDialog.getByLabel('Название').fill('Техническое обслуживание 4.1');
  await expect(createDialog.getByLabel('Дата начала')).toHaveAttribute('placeholder', 'ДД.ММ.ГГГГ');
  await createDialog.getByLabel('Дата начала').fill('06.04.2027');
  await createDialog.getByLabel('Дата выпуска').fill('09.04.2027');
  await expect(createDialog.locator('input[type=date]')).toHaveCount(0);
  await captureScreen(page, 'board-releases', 'backlog-create-version');
  await createDialog.getByRole('button', {name: 'Создать версию'}).click();
  await expect(panel.getByRole('button', {name: /Техническое обслуживание 4.1/})).toBeVisible();

  await target.click();
  await expect(row(staged.key)).toBeVisible();
  await expect(row(planned.key)).toHaveCount(0);
  await expect(row(incoming.key)).toHaveCount(0);
  await panel.getByRole('button', {name: 'Все задачи'}).click();
  // The rows hidden by the version filter return above the dragged one; drag once the list is whole.
  await expect(row(planned.key)).toBeVisible();
  await row(incoming.key).dragTo(target);
  await expect.poll(async () => (await data<Issue>(request.get('/api/issues/' + incoming.key), 200)).extensions?.fixVersions)
    .toEqual([delivery.id]);
  const menu = row(planned.key).getByLabel('Действия с задачей ' + planned.key);
  await menu.focus();
  await menu.press('Enter');
  const assignment = row(planned.key).getByRole('button', {name: 'Назначить версию'});
  await assignment.press('Enter');
  const picker = page.getByRole('dialog', {name: 'Назначить версию'});
  await expect(picker).toBeVisible();
  await picker.getByLabel('Версия').selectOption(delivery.id);
  await captureScreen(page, 'board-releases', 'backlog-assign-version');
  await picker.getByRole('button', {name: 'Назначить версию'}).press('Enter');
  await expect.poll(async () => new Set((await data<Issue>(request.get('/api/issues/' + planned.key), 200)).extensions?.fixVersions as string[]))
    .toEqual(new Set([delivery.id, routes.id]));

  const kanban = await data<Board>(request.post('/api' + path + '/boards', {
    headers, data: {name: 'Обработка накладных', kind: 'kanban'},
  }), 201);
  const done = kanban.columns.at(-1)!;
  const ready = await issue('Настроить контрольную выгрузку', {statusId: done.statusIds[0]});
  await page.goto(path + '/boards?board=' + kanban.id);
  const card = page.getByRole('article', {name: ready.key});
  await expect(card).toBeVisible();
  await page.getByRole('button', {name: 'Выпустить версию'}).click();
  const release = page.getByRole('dialog', {name: 'Выпустить версию'});
  await expect(release).toBeVisible();
  await release.getByLabel('Название').fill('Обмен с терминалами 4.2');
  await release.getByLabel('Дата выпуска').fill('11.04.2027');
  await expect(release.locator('input[type=date]')).toHaveCount(0);
  await captureScreen(page, 'board-releases', 'kanban-release');
  const accepted = page.waitForResponse(response =>
    response.url().endsWith('/boards/' + kanban.id + '/release') && response.request().method() === 'POST',
  );
  await release.getByRole('button', {name: 'Выпустить версию'}).click();
  const result = await accepted;
  expect(result.status()).toBe(202);
  await expect(card).toHaveCount(0);
  await expect(page.getByRole('link', {name: 'Обмен с терминалами 4.2'})).toBeVisible();
  const {id} = await result.json() as {id: string};
  const published = await data<ReleaseVersion>(request.get('/api' + path + '/versions/' + id), 200);
  expect(published).toMatchObject({status: 'released', releaseDate: '2027-04-11'});
});
