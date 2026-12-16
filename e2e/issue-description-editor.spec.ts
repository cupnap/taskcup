import {saveEvidenceScreenshot} from './screenshots';
import type { Page } from '@playwright/test';
import { expect, test, projectEvents, projectKey, signIn, uniqueEmail, type Account } from './fixtures';
import { join } from 'node:path';
import { documentLimits, type Board, type Issue, type Project, type WorkflowState } from '../packages/shared/src';

const doc = (...content: unknown[]) => ({type: 'doc', version: 1, content});
const p = (...content: unknown[]) => ({type: 'paragraph', content});
const text = (value: string, marks?: unknown[]) => marks ? {type: 'text', text: value, marks} : {type: 'text', text: value};
const checklist = doc(
  p(text('Приёмка рейса 34 на складе «Восток».')),
  {type: 'taskList', content: [
    {type: 'taskItem', attrs: {localId: 'seal', state: 'TODO'}, content: [text('Проверить пломбы')]},
    {type: 'taskItem', attrs: {localId: 'docs', state: 'DONE'}, content: [text('Сверить накладную')]},
  ]},
  {type: 'panel', attrs: {panelType: 'warning'}, content: [p(text('Хрупкий груз — не штабелировать'))]},
);

async function shoot(page: Page, name: string, prepare?: () => Promise<void>) {
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: width === 390 ? 844 : 960});
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({colorScheme: theme, reducedMotion: 'reduce'});
      if (prepare) await prepare();
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await saveEvidenceScreenshot(page, join('description-editor', name + '-' + width + '-' + theme + '.png'), {animations: 'disabled'});
    }
  }
  await page.setViewportSize({width: 1440, height: 960});
  await page.emulateMedia({colorScheme: 'light'});
}

async function prepareProject(page: Page, baseURL: string, administrator: Account, prefix: string) {
  const headers = await signIn(page.request, administrator, baseURL);
  const key = projectKey(prefix);
  const project = await (await page.request.post('/api/projects', {headers, data: {key, name: 'Склад «Восток»'}})).json() as Project;
  const issue = async (data: object) => {
    const response = await page.request.post('/api/projects/' + project.id + '/issues', {headers, data});
    expect(response.status(), await response.text()).toBe(201);
    return await response.json() as Issue;
  };
  return {headers, project, issue};
}

test('the issue card waits for the project renderer and keeps typed text through a renderer change', async ({page, baseURL, administrator}) => {
  const {headers, project, issue} = await prepareProject(page, baseURL!, administrator, 'RACE');
  const settings = '/api/projects/' + project.id + '/editor-settings';
  const setRenderer = async (description: 'plain' | 'rich') => {
    const response = await page.request.patch(settings, {headers, data: {renderers: {description}, confirmLoss: true}});
    expect(response.status(), await response.text()).toBe(200);
  };
  await setRenderer('plain');
  const original = '**Приёмка**\n\n# Сверить накладную';
  const created = await issue({title: 'Приёмка груза из Казани', description: original});
  let release = () => {};
  const held = new Promise<void>(resolve => {release = resolve;});
  const pending = page.waitForRequest(request => new URL(request.url()).pathname === settings);
  await page.route(settings, async route => {
    await held;
    await route.continue();
  });
  const description = page.locator('.issue-description');
  const editor = description.getByRole('textbox', {name: 'Описание', exact: true});
  const edit = description.getByRole('button', {name: 'Изменить поле «Описание»'});
  try {
    await projectEvents(page, '/browse/' + created.key);
    await pending;
    await expect(description.locator('.issue-description-view')).toContainText('Сверить накладную');
    await expect(description.getByRole('status')).toHaveCount(0);
    await edit.focus();
    await edit.press('Enter');
    await expect(description.getByRole('status')).toHaveText('Загрузка редактора…');
    await expect(description.locator('.issue-description-view')).toContainText('Сверить накладную');
    await expect(editor).toHaveCount(0);
    await shoot(page, 'renderer-loading', () => description.scrollIntoViewIfNeeded());
  } finally {
    release();
  }
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue(original);
  const draft = original + '\n\nСмена подтвердила приёмку.';
  await editor.fill(draft);

  const changed = page.waitForResponse(response => new URL(response.url()).pathname === settings &&
    response.request().method() === 'GET' && response.ok());
  await setRenderer('rich');
  expect(await (await changed).json()).toMatchObject({renderers: {description: 'rich'}});
  await expect(editor).toHaveValue(draft);
  await expect(editor).toBeFocused();
  await description.getByRole('button', {name: 'Сохранить', exact: true}).click();
  await expect(description.locator('.issue-description-view')).toContainText('Смена подтвердила приёмку.');
  await edit.click();
  await expect(description.locator('[contenteditable="true"]')).toContainText('Смена подтвердила приёмку.');
});

test('a board viewer reads the description through delayed settings, 403 and 500', async ({page, browser, baseURL, administrator}) => {
  const {headers, project, issue} = await prepareProject(page, baseURL!, administrator, 'VIEW');
  const projectPath = '/api/projects/' + project.id;
  const original = 'Сверить номера пломб с накладной № 418.';
  const created = await issue({title: 'Приёмка вагона', description: original});
  const boardResponse = await page.request.post(projectPath + '/boards', {headers, data: {name: 'Реестр приёмки', kind: 'business'}});
  expect(boardResponse.status()).toBe(201);
  const board = await boardResponse.json() as Board;
  expect((await page.request.patch('/api/boards/' + board.id, {headers, data: {
    name: board.name, version: board.version, swimlanes: 'none', columns: board.columns,
    presentation: {detail: {fields: ['status'], tabs: ['description']}},
  }})).status()).toBe(200);
  const viewer = {name: 'Пример Читателя Доски', email: uniqueEmail('board-reader'), password: 'Длинный-Пароль-418'};
  const invitation = await page.request.post('/api/invites', {headers, data: {name: viewer.name, email: viewer.email}});
  expect(invitation.status()).toBe(201);
  const {userId, url} = await invitation.json() as {userId: string; url: string};
  const context = await browser.newContext({baseURL});
  try {
    expect((await context.request.post('/api/invites/accept', {
      headers, data: {token: new URL(url).searchParams.get('token'), password: viewer.password},
    })).status()).toBe(204);
    await signIn(context.request, viewer, baseURL!);
    expect((await page.request.post(projectPath + '/members', {headers, data: {userId, role: 'viewer'}})).status()).toBe(201);

    const guest = await context.newPage();
    const settings = projectPath + '/editor-settings';
    const details = guest.getByRole('complementary', {name: created.title});
    const description = details.locator('.issue-description');
    for (const [status, code] of [[403, 'FORBIDDEN'], [500, 'UNKNOWN']] as const) {
      let release = () => {};
      const held = new Promise<void>(resolve => {release = resolve;});
      await guest.route(settings, async route => {
        await held;
        await route.fulfill({status, json: {error: {code, message: 'Settings unavailable'}}});
      });
      const isSettings = (url: string) => new URL(url).pathname === settings;
      try {
        await guest.goto('/boards/' + board.id);
        const pending = guest.waitForRequest(request => isSettings(request.url()));
        await guest.getByRole('article', {name: created.key}).getByRole('button', {name: 'Открыть панель задачи ' + created.key}).click();
        await pending;
        await expect(description.getByText(original)).toBeVisible();
        await expect(description.getByRole('status')).toHaveCount(0);
        const response = guest.waitForResponse(response => isSettings(response.url()) && response.status() === status);
        release();
        await response;
        await expect(description.getByText(original)).toBeVisible();
        await expect(description.getByRole('alert')).toHaveCount(0);
        await expect(description.getByRole('button', {name: 'Изменить поле «Описание»'})).toHaveCount(0);
        if (status === 403) await shoot(guest, 'board-reader-description');
      } finally {
        release();
        await guest.unroute(settings);
      }
    }
  } finally {
    await context.close();
  }
});

test('create keeps the first ready renderer and the typed description through a settings update', async ({page, baseURL, administrator}) => {
  const {headers, project} = await prepareProject(page, baseURL!, administrator, 'FORM');
  const settings = '/api/projects/' + project.id + '/editor-settings';
  const setRenderer = async (description: 'plain' | 'rich') => {
    const response = await page.request.patch(settings, {headers, data: {renderers: {description}, confirmLoss: true}});
    expect(response.status(), await response.text()).toBe(200);
  };
  await setRenderer('plain');
  let release = () => {};
  const held = new Promise<void>(resolve => {release = resolve;});
  await page.route(settings, async route => {
    await held;
    await route.continue();
  });
  const dialog = page.getByRole('dialog', {name: 'Создать задачу'});
  const editor = dialog.getByRole('textbox', {name: 'Описание', exact: true});
  const title = 'Сверить накладную ночной смены';
  try {
    await projectEvents(page, '/projects/' + project.id + '/issues');
    await page.getByRole('button', {name: 'Создать задачу', exact: true}).first().click();
    await dialog.getByRole('textbox', {name: 'Заголовок', exact: true}).fill(title);
    await expect(dialog.getByText('Загрузка редактора…')).toBeVisible();
    await expect(editor).toHaveCount(0);
    await shoot(page, 'create-renderer-loading');
  } finally {
    release();
  }
  await expect(editor).toHaveJSProperty('tagName', 'TEXTAREA');
  await editor.focus();
  const draft = 'Груз опломбирован.\n\nНакладная № 417.';
  await editor.fill(draft);
  const changed = page.waitForResponse(response => new URL(response.url()).pathname === settings &&
    response.request().method() === 'GET' && response.ok());
  await setRenderer('rich');
  expect(await (await changed).json()).toMatchObject({renderers: {description: 'rich'}});
  await expect(editor).toBeFocused();
  await expect(editor).toHaveJSProperty('tagName', 'TEXTAREA');
  await expect(editor).toHaveValue(draft);
  await editor.press('Control+Enter');
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('heading', {name: title, exact: true})).toBeVisible();
  await expect(page.locator('.issue-description-view')).toContainText('Накладная № 417.');
});

test('a concurrent description save offers compare, overwrite or take the saved text', async ({page, baseURL, administrator}) => {
  const {headers, issue} = await prepareProject(page, baseURL!, administrator, 'KONF');
  const created = await issue({title: 'Приёмка рейса 34', description: checklist});
  await page.goto('/browse/' + created.key);
  await page.getByRole('button', {name: 'Изменить поле «Описание»'}).click();
  const editor = page.getByRole('textbox', {name: 'Описание', exact: true});
  await editor.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(' Добавил замечание кладовщика.');
  const saved = await page.request.patch('/api/issues/' + created.key, {
    headers, data: {description: doc(p(text('Коллега уже сверил пломбы и накладную.'))), descriptionVersion: created.descriptionVersion},
  });
  expect(saved.status()).toBe(200);
  await page.getByRole('button', {name: 'Сохранить', exact: true}).click();
  const alert = page.getByRole('alert').filter({hasText: 'Текст изменился, пока вы редактировали'});
  await expect(alert).toBeVisible();
  await expect(page.getByRole('button', {name: 'Сравнить', exact: true})).toBeFocused();
  await page.getByRole('button', {name: 'Сравнить', exact: true}).click();
  await expect(page.getByText('Сохранённая версия', {exact: true})).toBeVisible();
  await expect(page.getByText('Ваша версия', {exact: true})).toBeVisible();
  await shoot(page, 'conflict-compare');
  await page.getByRole('button', {name: 'Сохранить мою версию', exact: true}).click();
  await expect(alert).toHaveCount(0);
  await expect.poll(async () => (await (await page.request.get('/api/issues/' + created.key)).json() as Issue).description)
    .toContain('Добавил замечание кладовщика.');
});

test('the editor explains a text that is too long before saving', async ({page, baseURL, administrator}) => {
  const {issue} = await prepareProject(page, baseURL!, administrator, 'PRED');
  const sentence = 'Паллета принята без повреждений, пломба целая, накладная сверена. ';
  const body = sentence.repeat(Math.ceil(documentLimits.maxText / sentence.length)).slice(0, documentLimits.maxText - 10);
  const created = await issue({title: 'Длинный акт приёмки', description: doc(...Array.from({length: Math.ceil(body.length / 5000)},
    (_, index) => p(text(body.slice(index * 5000, (index + 1) * 5000)))))});
  await page.goto('/browse/' + created.key);
  await page.getByRole('button', {name: 'Изменить поле «Описание»'}).click();
  const editor = page.getByRole('textbox', {name: 'Описание', exact: true});
  await editor.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(' Дополнение к акту от смены.');
  const limit = page.getByRole('alert').filter({hasText: 'Слишком много текста'});
  await expect(limit).toBeVisible();
  await shoot(page, 'limit-text', () => limit.evaluate((element) => element.scrollIntoView({block: 'end'})));
});

test('inserting markup from a slash command keeps existing blocks', async ({page, baseURL, administrator}) => {
  const {issue} = await prepareProject(page, baseURL!, administrator, 'VIKI');
  const created = await issue({title: 'Регламент приёмки', description: doc(
    {type: 'heading', attrs: {level: 2}, content: [text('Порядок')]},
    checklist.content[1],
    p(text('Сначала '), text('пломбы', [{type: 'strong'}]), text(', потом накладная.')),
  )});
  await page.goto('/browse/' + created.key);
  await page.getByRole('button', {name: 'Изменить поле «Описание»'}).click();
  const editor = page.getByRole('textbox', {name: 'Описание', exact: true});
  await editor.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/wiki');
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', {name: 'Вставить разметку'});
  const markup = dialog.getByRole('textbox', {name: 'Markdown или wiki-разметка Jira'});
  await expect(markup).toHaveValue('');
  await expect(markup).toBeFocused();
  await markup.fill('{code:sql}\nSELECT 42{code}\n\n*Ведомость* подписана');
  await shoot(page, 'insert-markup', async () => {
    const styleLabel = page.locator('.rt-style-button > span').first();
    await expect.poll(() => styleLabel.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await expect.poll(() => dialog.evaluate((element) => {
      const {left, right, top, bottom} = element.getBoundingClientRect();
      return left >= 0 && right <= innerWidth && top >= 0 && bottom <= innerHeight;
    })).toBe(true);
  });
  await markup.press('Control+Enter');
  await expect(dialog).toHaveCount(0);
  await expect(editor).toBeFocused();
  await expect(editor.locator('h2')).toHaveText('Порядок');
  await expect(editor.locator('pre')).toContainText('SELECT 42');
  await expect(editor.locator('strong').last()).toHaveText('Ведомость');
  await page.getByRole('button', {name: 'Сохранить', exact: true}).click();
  await expect(editor).toHaveCount(0);
  const saved = await (await page.request.get('/api/issues/' + created.key)).json() as Issue;
  expect(saved.descriptionDocument.content.slice(0, 3)).toEqual(created.descriptionDocument.content);
  await page.getByRole('button', {name: 'История', exact: true}).click();
  const before = page.locator('.issue-history-values details').first();
  await before.locator('summary').click();
  await expect(before.locator('strong')).toHaveText('пломбы');
  await shoot(page, 'document-history', () => before.evaluate((element) => element.scrollIntoView({block: 'center'})));

});

test('the transition screen edits the description document and keeps its checklist', async ({page, baseURL, administrator}) => {
  const {headers, project, issue} = await prepareProject(page, baseURL!, administrator, 'PERH');
  const path = '/api/projects/' + project.id;
  const {live, version} = await (await page.request.get(path + '/workflow')).json() as WorkflowState;
  const done = live.statuses.find((s) => s.category === 'done')!;
  const working = live.statuses.find((s) => s.category === 'in_progress')!;
  Object.assign(live.workflows[0]!.transitions.find((e) => e.to === done.id)!, {name: 'Закрыть приёмку', screenFields: ['description']});
  const draft = await page.request.put(path + '/workflow/draft', {headers, data: {version, scheme: live}});
  expect(draft.ok(), await draft.text()).toBe(true);
  expect((await page.request.post(path + '/workflow/publish', {headers, data: {version: (await draft.json()).version}})).ok()).toBe(true);
  const created = await issue({title: 'Приёмка рейса 35', description: doc(...checklist.content, p(text('Итог смены:'))), statusId: working.id});
  await page.goto('/browse/' + created.key);
  const trigger = page.locator('.issue-status-trigger');
  await trigger.click();
  await page.getByRole('button', {name: done.name, exact: true}).click();
  const dialog = page.getByRole('dialog', {name: 'Закрыть приёмку'});
  const editor = dialog.getByRole('textbox', {name: /Описание/});
  await expect(dialog.getByText('Описание', {exact: true})).toBeVisible();
  await expect(editor.locator('[data-type="taskItem"], li[data-checked]').first()).toBeVisible();
  await editor.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(' осмотрено, замечаний нет.');
  await shoot(page, 'transition-description');
  await dialog.getByRole('button', {name: done.name, exact: true}).click();
  await expect(dialog).toHaveCount(0);
  const saved = await (await page.request.get('/api/issues/' + created.key)).json() as Issue;
  expect(saved.descriptionDocument.content.map((block) => block.type)).toEqual(['paragraph', 'taskList', 'panel', 'paragraph']);
  expect(JSON.stringify(saved.descriptionDocument)).toContain('"localId":"seal"');
});

test('a field configured as plain text saves and displays literal text and line breaks', async ({page, baseURL, administrator}) => {
  const {headers, project, issue} = await prepareProject(page, baseURL!, administrator, 'TEXT');
  const settings = '/api/projects/' + project.id + '/editor-settings';
  expect((await page.request.patch(settings, {headers, data: {renderers: {description: 'plain'}, confirmLoss: true}})).status()).toBe(200);
  const literal = '**Казань**\n\n# Сверить ведомость';
  const created = await issue({title: 'Опись', description: literal});
  const renderers = page.waitForResponse(response => new URL(response.url()).pathname === settings);
  await page.goto('/browse/' + created.key);
  expect((await renderers).status()).toBe(200);
  await page.getByRole('button', {name: 'Изменить поле «Описание»'}).click();
  const textarea = page.getByRole('textbox', {name: 'Описание', exact: true});
  await expect(textarea).toHaveValue(literal);
  const edited = literal + '\n\n[Пломбы](https://example.test)';
  await textarea.fill(edited);
  await shoot(page, 'plain-description');
  await textarea.press('Control+Enter');
  await expect(textarea).toHaveCount(0);
  await expect.poll(() => page.locator('.rt-plain').textContent()).toBe(edited);
  await expect(page.locator('.rt-plain').locator('strong, a, h1')).toHaveCount(0);
  const saved = await (await page.request.get('/api/issues/' + created.key)).json() as Issue;
  expect(saved.description).toBe(edited);
  expect(saved.descriptionDocument).toEqual(doc(
    p(text('**Казань**')), {type: 'paragraph'}, p(text('# Сверить ведомость')), {type: 'paragraph'}, p(text('[Пломбы](https://example.test)')),
  ));
});
