import {saveEvidenceScreenshot} from './screenshots';
import {basename, join} from 'node:path';
import type { APIRequestContext, APIResponse, Browser, Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import type { Board, BoardIssue, Issue, Project, User } from '../packages/shared/src';
import { shortcutCatalog } from '../apps/web/src/modules/keyboard/catalog';
import { expect, projectEvents, projectKey, signIn, test, uniqueEmail, type Account } from './fixtures';

async function payload<T>(response: APIResponse, status: number) {
  const body = await response.text();
  expect(response.status(), body).toBe(status);
  return (body ? JSON.parse(body) : undefined) as T;
}

async function kanban(request: APIRequestContext, headers: Record<string, string>, titles: string[], prefix = 'KBP') {
  const project = await payload<Project>(await request.post('/api/projects', {headers, data: {name: 'Сборка заказов склада', key: projectKey(prefix)}}), 201);
  const issues: Issue[] = [];
  for (const title of titles)
    issues.push(await payload<Issue>(await request.post('/api/projects/' + project.id + '/issues', {headers, data: {title, assigneeId: null}}), 201));
  const board = await payload<Board>(await request.post('/api/projects/' + project.id + '/boards', {headers, data: {name: 'Поток комплектации', kind: 'kanban'}}), 201);
  return {project, issues, board, url: '/projects/' + project.id + '/boards?board=' + board.id};
}

async function invite(page: Page, browser: Browser, baseURL: string, headers: Record<string, string>, name: string) {
  const account: Account = {name, email: uniqueEmail('keyboard-shortcuts'), password: 'Длинный-Пароль-Клавиш-53'};
  const created = await payload<{userId: string; url: string}>(await page.request.post('/api/invites', {headers, data: {name, email: account.email}}), 201);
  const context = await browser.newContext({baseURL});
  await payload(await context.request.post('/api/invites/accept', {
    headers, data: {token: new URL(created.url).searchParams.get('token'), password: account.password},
  }), 204);
  await signIn(context.request, account, baseURL);
  return {account, userId: created.userId, context};
}

const columnKeys = (page: Page, column: string) =>
  page.locator('.board-cell[data-board-column="' + column + '"] [data-board-card]').evaluateAll(cards => cards.map(card => card.getAttribute('aria-label')));

test('shortcut and contrast preferences follow the account to another browser and adopt the old browser setting', async ({page, browser, baseURL, administrator}) => {
  await signIn(page.request, administrator, baseURL!);
  await page.goto('/projects');
  await expect(page.getByRole('button', {name: 'Палитра команд'})).toBeVisible();
  await page.keyboard.press('Shift+Slash');
  const help = page.getByRole('dialog', {name: 'Горячие клавиши'});
  await help.getByRole('checkbox', {name: 'Горячие клавиши включены'}).uncheck();
  await help.getByRole('checkbox', {name: 'Повышенный контраст'}).check();
  await expect.poll(async () => {
    const profile = await payload<User & {keyboardShortcuts: boolean; increasedContrast: boolean}>(await page.request.get('/api/profile'), 200);
    return [profile.keyboardShortcuts, profile.increasedContrast];
  }).toEqual([false, true]);

  const other = await browser.newContext({baseURL});
  try {
    await signIn(other.request, administrator, baseURL!);
    const tablet = await other.newPage();
    await tablet.goto('/projects');
    await expect(tablet.getByRole('button', {name: 'Палитра команд'})).toBeVisible();
    await expect(tablet.locator('html')).toHaveAttribute('data-contrast', 'more');
    await tablet.keyboard.press('Shift+Slash');
    await expect(tablet.getByRole('dialog', {name: 'Горячие клавиши'})).toHaveCount(0);
    await tablet.goto('/profile');
    await expect(tablet.getByRole('checkbox', {name: 'Горячие клавиши включены'})).not.toBeChecked();
    await expect(tablet.getByRole('checkbox', {name: 'Повышенный контраст'})).toBeChecked();
    await expect(tablet.getByText('Настройки сохраняются в этом браузере')).toHaveCount(0);
  } finally {
    await other.close();
  }

  const headers = await signIn(page.request, administrator, baseURL!);
  const legacy = await invite(page, browser, baseURL!, headers, 'Прежний Участник');
  try {
    await legacy.context.addInitScript(id => {
      localStorage.setItem('taskcup.keyboard.' + id, JSON.stringify({enabled: false, contrast: true}));
    }, legacy.userId);
    const old = await legacy.context.newPage();
    await old.goto('/projects');
    await expect.poll(async () => {
      const profile = await payload<{keyboardShortcuts: boolean; increasedContrast: boolean}>(await old.request.get('/api/profile'), 200);
      return [profile.keyboardShortcuts, profile.increasedContrast];
    }).toEqual([false, true]);
  } finally {
    await legacy.context.close();
  }
});

test('a card selected with j on the board accepts o, e, a, i, m and period like an issue in the list', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const {issues: [first], url} = await kanban(page.request, headers, ['Скомплектовать заказ для аптеки № 12']);
  await page.goto(url);
  const card = page.getByRole('article', {name: first!.key, exact: true});
  await expect(card).toBeVisible();
  await page.keyboard.press('j');
  await expect(card.locator('[data-board-card-link]')).toBeFocused();

  await page.keyboard.press('e');
  const editor = page.getByRole('dialog', {name: 'Редактировать задачу'});
  await expect(editor.getByRole('textbox', {name: 'Заголовок', exact: true})).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(editor).toBeHidden();
  const panel = page.getByRole('dialog', {name: 'Задача ' + first!.key});
  await expect(panel).toBeVisible();

  await page.keyboard.press('a');
  await expect(page.getByRole('dialog', {name: 'Назначить исполнителя'}).getByRole('combobox', {name: 'Исполнитель'})).toBeFocused();
  await page.keyboard.press('Escape');
  await page.keyboard.press('i');
  await expect.poll(async () => (await payload<Issue>(await page.request.get('/api/issues/' + first!.key), 200)).assignee?.name).toBe(administrator.name);
  await page.keyboard.press('m');
  await expect(panel.getByRole('textbox', {name: 'Добавить комментарий', exact: true})).toBeFocused();
  await page.keyboard.press('Escape');
  await page.locator('main').focus();
  await page.keyboard.press('Period');
  await expect(page.getByRole('dialog', {name: 'Операции с задачей'})).toBeVisible();
  await page.keyboard.press('Escape');

  await page.keyboard.press('t');
  await expect(panel).toBeHidden();
  await expect(card.locator('[data-board-card-link]')).toBeFocused();
  await page.keyboard.press('t');
  await expect(panel).toBeVisible();
  await page.keyboard.press('t');
  await expect(panel).toBeHidden();
  await page.keyboard.press('t');
  await expect(panel.getByRole('link', {name: 'Открыть страницу'})).toBeVisible();
  await page.keyboard.press('Shift+Slash');
  const help = page.getByRole('dialog', {name: 'Горячие клавиши'});
  await expect(help.getByRole('heading', {level: 3}).first()).toHaveText('Доска');
  await page.keyboard.press('Escape');
  await expect(panel).toBeVisible();
  await page.keyboard.press('o');
  await expect(page).toHaveURL('/browse/' + first!.key);
});

test('board viewers select cards with the keyboard but cannot edit, assign or rank them', async ({page, browser, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const {project, issues, url} = await kanban(page.request, headers, ['Проверить маркировку паллет', 'Пересчитать возвраты']);
  const viewer = await invite(page, browser, baseURL!, headers, 'Пример Зрителя');
  try {
    await payload(await page.request.post('/api/projects/' + project.id + '/members', {headers, data: {userId: viewer.userId, role: 'viewer'}}), 201);
    const reader = await viewer.context.newPage();
    await reader.goto(url);
    const column = await reader.locator('[data-board-card]').first().evaluate(card => card.closest<HTMLElement>('[data-board-column]')!.dataset.boardColumn!);
    const before = await columnKeys(reader, column);
    await reader.keyboard.press('j');
    await reader.keyboard.press('j');
    for (const key of ['e', 'a', 'i']) {
      await reader.keyboard.press(key);
      await expect(reader.locator('dialog[open]')).toHaveCount(0);
    }
    await reader.keyboard.press('s');
    await reader.keyboard.press('t');
    await reader.waitForTimeout(500);
    expect(await columnKeys(reader, column)).toEqual(before);
    for (const issue of issues)
      expect((await payload<Issue>(await page.request.get('/api/issues/' + issue.key), 200)).assigneeId).toBeNull();
  } finally {
    await viewer.context.close();
  }
});

test('board shortcuts send cards to the top and bottom, toggle swimlanes and presentation mode, and switch views', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const {project, issues, board, url} = await kanban(page.request, headers, ['Упаковать фильтры', 'Снять остатки смазки', 'Промаркировать коробки']);
  await payload(await page.request.patch('/api/issues/' + issues[0]!.key, {headers, data: {assigneeId: (await payload<User>(await page.request.get('/api/profile'), 200)).id}}), 200);
  const current = await payload<Board>(await page.request.get('/api/boards/' + board.id), 200);
  await payload(await page.request.patch('/api/boards/' + board.id, {headers, data: {
    name: current.name, columns: current.columns, version: current.version, swimlanes: 'assignee',
  }}), 200);
  await page.goto(url);
  await expect(page.locator('[data-board-card]')).toHaveCount(3);
  const column = await page.locator('[data-board-card]').first().evaluate(card => card.closest<HTMLElement>('[data-board-column]')!.dataset.boardColumn!);
  await page.keyboard.press('-');
  const lanes = page.locator('.board-lane button[aria-expanded]');
  await expect(lanes).toHaveCount(2);
  await expect(lanes.nth(0)).toHaveAttribute('aria-expanded', 'false');
  await expect(lanes.nth(1)).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('[data-board-card]')).toHaveCount(0);
  await page.keyboard.press('-');
  await expect(page.locator('[data-board-card]')).toHaveCount(3);
  const laned = await payload<Board>(await page.request.get('/api/boards/' + board.id), 200);
  await payload(await page.request.patch('/api/boards/' + board.id, {headers, data: {
    name: laned.name, columns: laned.columns, version: laned.version, swimlanes: 'none',
  }}), 200);
  await page.reload();
  await expect(page.locator('[data-board-card]')).toHaveCount(3);
  const initial = await columnKeys(page, column);
  expect(initial).toHaveLength(3);

  await page.getByRole('article', {name: initial[2]!, exact: true}).locator('[data-board-card-link]').focus();
  await page.keyboard.press('s');
  await page.keyboard.press('t');
  await expect.poll(() => columnKeys(page, column)).toEqual([initial[2], initial[0], initial[1]]);
  await expect.poll(async () => {
    const cards = await payload<{items: BoardIssue[]}>(await page.request.get('/api/boards/' + board.id + '/cards?view=board&columnId=' + column), 200);
    return cards.items.map(item => item.key);
  }).toEqual([initial[2], initial[0], initial[1]]);
  await expect(page.getByRole('status').filter({hasText: 'Задачи перемещены.'})).toHaveCount(1);
  await page.getByRole('article', {name: initial[2]!, exact: true}).locator('[data-board-card-link]').focus();
  await page.keyboard.press('s');
  await page.keyboard.press('b');
  await expect.poll(() => columnKeys(page, column)).toEqual([initial[0], initial[1], initial[2]]);

  const root = page.locator('html');
  await page.locator('main').focus();
  await page.keyboard.press('z');
  await expect(root).toHaveAttribute('data-presentation', 'collapsed');
  await expect.soft(page.getByRole('status').filter({hasText: 'Режим презентации: панели скрыты.'})).toHaveCount(1, {timeout: 2000});
  await expect(page.locator('.sidebar')).toBeHidden();
  await page.keyboard.press('z');
  await expect(root).toHaveAttribute('data-presentation', 'contrast');
  await expect.soft(page.getByRole('status').filter({hasText: 'Режим презентации: повышенный контраст.'})).toHaveCount(1, {timeout: 2000});
  await page.keyboard.press('z');
  await expect(root).not.toHaveAttribute('data-presentation', /.+/);
  await expect(page.locator('.sidebar')).toBeVisible();
  await expect.soft(page.getByRole('status').filter({hasText: 'Режим презентации: обычный вид.'})).toHaveCount(1, {timeout: 2000});

  await page.keyboard.press('3');
  await expect(page).toHaveURL(new RegExp('/projects/' + project.id + '/reports\\?.*board=' + board.id));
  await page.goBack();
  const scrum = (await payload<{items: Board[]}>(await page.request.get('/api/projects/' + project.id + '/boards'), 200)).items.find(item => item.kind === 'scrum')!;
  await page.goto('/projects/' + project.id + '/boards?board=' + scrum.id);
  await expect(page.locator('.agile-view-toggle')).toBeVisible();
  await page.locator('main').focus();
  await page.keyboard.press('1');
  await expect(page).toHaveURL(/view=backlog/);
  await expect(page.locator('.backlog-issue-link').first()).toBeVisible();
  const rows = () => page.locator('[data-backlog-issue] .backlog-issue-link code').allInnerTexts();
  const backlog = await rows();
  await page.locator('main').focus();
  await page.keyboard.press('j');
  await page.keyboard.press('j');
  await expect(page.locator('.backlog-issue-link').nth(1)).toBeFocused();
  await page.keyboard.press('s');
  await page.keyboard.press('t');
  await expect.poll(rows).toEqual([backlog[1], backlog[0], ...backlog.slice(2)]);
  const saved = async () => (await payload<{items: BoardIssue[]}>(
    await page.request.get('/api/boards/' + scrum.id + '/cards?view=backlog'), 200)).items.map(item => item.key);
  await expect.poll(saved).toEqual([backlog[1], backlog[0], ...backlog.slice(2)]);
  await page.getByRole('link', {name: new RegExp(backlog[1]!)}).first().focus();
  await page.keyboard.press('s');
  await page.keyboard.press('b');
  await expect.poll(rows).toEqual([backlog[0], ...backlog.slice(2), backlog[1]]);
  await expect.poll(saved).toEqual([backlog[0], ...backlog.slice(2), backlog[1]]);
  await page.locator('main').focus();
  await page.keyboard.press('2');
  await expect(page).not.toHaveURL(/view=backlog/);
});

test('help lists every shortcut by section with the current screen first', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const {issues: [issue], url} = await kanban(page.request, headers, ['Проверить тару для заморозки']);
  const sections = ['Общие', 'Списки задач', 'Задача', 'Доска', 'Бэклог'];
  const headings = (page: Page) => page.getByRole('dialog', {name: 'Горячие клавиши'}).getByRole('heading', {level: 3}).allInnerTexts();
  await page.goto('/projects');
  await expect(page.getByRole('button', {name: 'Палитра команд'})).toBeVisible();
  await page.keyboard.press('Shift+Slash');
  await expect(page.getByRole('dialog', {name: 'Горячие клавиши'})).toBeVisible();
  expect(await headings(page)).toEqual(sections);
  const help = page.getByRole('dialog', {name: 'Горячие клавиши'});
  for (const label of ['Следующая задача', 'Редактировать задачу', 'Переместить в начало колонки', 'Режим презентации', 'Свернуть или развернуть все дорожки'])
    await expect(help.getByText(label, {exact: true}).first()).toBeVisible();
  await page.keyboard.press('Escape');
  await page.goto(url);
  await expect(page.locator('[data-board-card]').first()).toBeVisible();
  await page.keyboard.press('Shift+Slash');
  expect((await headings(page))[0]).toBe('Доска');
  await page.keyboard.press('Escape');
  await page.goto('/browse/' + issue!.key);
  await expect(page.getByRole('heading', {name: issue!.title})).toBeVisible();
  await page.keyboard.press('Shift+Slash');
  expect((await headings(page))[0]).toBe('Задача');
});

test('disabled shortcuts silence every catalogued shortcut except the palette', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const {project, board, issues: [issue], url} = await kanban(page.request, headers, ['Сверить партию перчаток', 'Принять заказ']);
  await payload(await page.request.patch('/api/boards/' + board.id, {headers, data: {
    name: board.name, columns: board.columns, version: board.version, swimlanes: 'assignee',
  }}), 200);
  const backlog = await scrumBacklog(page, project);
  const requests: string[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && /\/api\/boards\/[^/]+\/move$/.test(request.url())) requests.push(request.url());
  });
  await payload(await page.request.patch('/api/profile', {headers, data: {keyboardShortcuts: false}}), 200);
  const sequences = [...new Set(Object.values(shortcutCatalog).flat().map(entry => entry.keys))].filter(keys => !/^(?:Mod|Ctrl)\+/.test(keys));
  expect(sequences).toEqual(expect.arrayContaining(['?', '/', '.', 'c', 'j', 'k', 'e', 'a', 'i', 'm', 'g d', 's t', 'z', '-', '1']));
  const press = (key: string) => ({'?': 'Shift+Slash', '/': 'Slash', '.': 'Period', '-': 'Minus'}[key] ?? key);
  for (const target of ['/browse/' + issue!.key, url, backlog.url]) {
    await page.goto(target);
    await expect(page.getByRole('button', {name: 'Палитра команд'})).toBeVisible();
    const lane = page.locator('.board-lane button[aria-expanded]').first();
    if (target === url) await expect(lane).toHaveAttribute('aria-expanded', 'true');
    else if (target === backlog.url) await expect(page.locator('.backlog-issue-link').first()).toBeVisible();
    else await expect(page.getByRole('heading', {name: issue!.title})).toBeVisible();
    for (const sequence of sequences) {
      const rowLinks = page.locator(target === url ? '[data-board-card-link]' : '.backlog-issue-link');
      const row = sequence === 'k' || sequence === 's t' ? rowLinks.last() : rowLinks.first();
      const start = target !== '/browse/' + issue!.key && ['k', 'm', 's t', 's b', 't', 'i'].includes(sequence) ? row : page.locator('main');
      await start.focus();
      for (const key of sequence.split(' ')) await page.keyboard.press(press(key));
      await expect(start, target + ' ' + sequence).toBeFocused();
      await expect(page.locator('dialog[open], aside[role="dialog"]'), target + ' ' + sequence).toHaveCount(0);
      expect(new URL(page.url()).pathname + new URL(page.url()).search, sequence).toBe(target);
      await expect(page.locator('html')).not.toHaveAttribute('data-presentation', /.+/);
      if (target === url) await expect(lane).toHaveAttribute('aria-expanded', 'true');
    }
  }
  expect(requests).toEqual([]);
  expect((await payload<Issue>(await page.request.get('/api/issues/' + issue!.key), 200)).assigneeId).toBeNull();
  await page.keyboard.press('Control+k');
  await expect(page.getByRole('dialog', {name: 'Палитра команд'})).toBeVisible();
});

test('symbol shortcuts follow the typed character in Russian and English layouts and the palette list is not a tab stop', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const {issues: [issue]} = await kanban(page.request, headers, ['Проверить пломбы рефрижератора']);
  await page.goto('/browse/' + issue!.key);
  await expect(page.getByRole('heading', {name: issue!.title})).toBeVisible();
  const type = (init: {key: string; code: string; shiftKey?: boolean}) => page.evaluate(value => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', {...value, bubbles: true, cancelable: true}));
  }, init);
  const operations = page.getByRole('dialog', {name: 'Операции с задачей'});
  await type({key: 'ю', code: 'Period'});
  await expect(operations).toHaveCount(0);
  await type({key: ',', code: 'Slash', shiftKey: true});
  await expect(page.getByRole('dialog', {name: 'Горячие клавиши'})).toHaveCount(0);
  await type({key: '.', code: 'Slash'});
  await expect(operations).toBeVisible();
  await page.keyboard.press('Escape');
  await type({key: '?', code: 'Digit7', shiftKey: true});
  await expect(page.getByRole('dialog', {name: 'Горячие клавиши'})).toBeVisible();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Period');
  await expect(operations).toBeVisible();
  await page.keyboard.press('Escape');

  await page.keyboard.press('Control+k');
  const palette = page.getByRole('dialog', {name: 'Палитра команд'});
  await expect(palette.getByRole('combobox')).toBeFocused();
  for (let step = 0; step < 4; step++) {
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => document.activeElement?.getAttribute('role'))).not.toBe('listbox');
  }
});

test('the English palette uses one term for issues', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const {issues: [issue]} = await kanban(page.request, headers, ['Check the cold room seals'], 'KEN');
  await payload(await page.request.patch('/api/profile', {headers, data: {language: 'en'}}), 200);
  await page.goto('/browse/' + issue!.key);
  await expect(page.getByRole('heading', {name: issue!.title})).toBeVisible();
  for (const [key, name] of [['Period', 'Issue operations'], ['Control+k', 'Command palette']] as const) {
    await page.keyboard.press(key);
    const dialog = page.getByRole('dialog', {name});
    await expect(dialog.getByRole('option').first()).toBeVisible();
    expect(await dialog.innerText()).not.toMatch(/work items?/i);
    await page.keyboard.press('Escape');
  }
});


const link = (page: Page, key: string) => page.getByRole('article', {name: key, exact: true}).locator('[data-board-card-link]');
const press = async (page: Page, ...keys: string[]) => {for (const key of keys) await page.keyboard.press(key);};
const dialog = (page: Page, key: string) => page.getByRole('dialog', {name: 'Задача ' + key, exact: true});

function holdRequest() {
  let release!: () => void;
  const pending = new Promise<void>(resolve => {release = resolve;});
  return {pending, release};
}
const keyboardBoard = (request: APIRequestContext, headers: Record<string, string>) => kanban(request, headers, [
  'Сверить маркировку коробок', 'Взвесить партию бинтов', 'Проверить накладную для аптеки',
], 'KBR');
async function member(page: Page, browser: Browser, baseURL: string, headers: Record<string, string>, project: string) {
  const account = await invite(page, browser, baseURL, headers, 'Пример Пользователя Клавиатуры');
  await payload(await page.request.post(project + '/members', {headers, data: {userId: account.userId, role: 'member'}}), 201);
  return {...account, headers: await signIn(account.context.request, account.account, baseURL)};
}

test('open devices apply live preference changes and preserve parallel partial writes', async ({page, browser, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const other = await browser.newContext({baseURL});
  try {
    const secondHeaders = await signIn(other.request, administrator, baseURL!);
    const tablet = await other.newPage();
    await Promise.all([page.goto('/profile'), tablet.goto('/profile')]);
    const keys = (screen: Page) => screen.getByRole('checkbox', {name: 'Горячие клавиши включены'});
    const contrast = (screen: Page) => screen.getByRole('checkbox', {name: 'Повышенный контраст'});
    await expect(keys(tablet)).toBeChecked();
    await expect(contrast(tablet)).not.toBeChecked();
    const update = page.waitForResponse(r => r.url().endsWith('/api/profile') && r.request().method() === 'PATCH');
    await keys(page).uncheck();
    expect((await update).status()).toBe(200);
    const more = page.waitForResponse(r => r.url().endsWith('/api/profile') && r.request().method() === 'PATCH');
    await contrast(page).check();
    expect((await more).status()).toBe(200);
    await expect.soft(keys(tablet)).not.toBeChecked({timeout: 3000});
    await expect.soft(contrast(tablet)).toBeChecked({timeout: 3000});
    await expect.soft(tablet.locator('html')).toHaveAttribute('data-contrast', 'more', {timeout: 3000});
    await tablet.locator('main').focus();
    await press(tablet, 'Shift+Slash');
    const help = tablet.getByRole('dialog', {name: 'Горячие клавиши'});
    expect.soft(await help.isVisible()).toBe(false);
    const responses = await Promise.all([
      page.request.patch('/api/profile', {headers, data: {theme: 'dark', language: 'en', timeZone: 'Europe/Athens'}}),
      other.request.patch('/api/profile', {headers: secondHeaders, data: {keyboardShortcuts: true}}),
      other.request.patch('/api/profile', {headers: secondHeaders, data: {increasedContrast: false}}),
    ]);
    const result = await payload<User>(await tablet.request.get('/api/profile'), 200);
    const fields = [result.theme, result.language, result.timeZone, result.keyboardShortcuts, result.increasedContrast];
    expect(responses.map(r => r.status())).toEqual([200, 200, 200]);
    expect(fields).toEqual(['dark', 'en', 'Europe/Athens', true, false]);
  } finally {await other.close();}
});

test('legacy preference from another browser after a server choice', async ({page, browser, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  await payload(await page.request.patch('/api/profile', {headers, data:{keyboardShortcuts: false, increasedContrast: true}}), 200);
  const settled = await payload<User>(await page.request.patch('/api/profile', {headers, data:{keyboardShortcuts: true, increasedContrast: false}}), 200);
  const old = await browser.newContext({baseURL});
  try {
    await signIn(old.request, administrator, baseURL!);
    const device = await old.newPage();
    await device.addInitScript(id => localStorage.setItem('taskcup.keyboard.' + id, JSON.stringify({enabled: false, contrast: true})), settled.id);
    await device.goto('/profile');
    await expect(device.getByRole('heading', {name: 'Профиль', exact: true})).toBeVisible();
    await expect.poll(() => device.evaluate(id => localStorage.getItem('taskcup.keyboard.' + id), settled.id)).toBeNull();
    const result = await payload<User>(await page.request.get('/api/profile'), 200);
    expect.soft([result.keyboardShortcuts, result.increasedContrast]).toEqual([true, false]);
  } finally {await old.close();}
});

test('focus follows the card moved by another account', async ({page, browser, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const {project: {id}, board, issues, url} = await keyboardBoard(page.request, headers);
  const issue = issues[0]!;
  const other = await member(page, browser, baseURL!, headers, '/api/projects/' + id);
  await projectEvents(page, url);
  await expect(link(page, issue.key)).toBeVisible();
  await press(page, 'j');
  await expect(link(page, issue.key)).toBeFocused();
  const start = await link(page, issue.key).evaluate(node => node.closest<HTMLElement>('.board-cell')?.dataset.boardColumn);
  const to = board.columns.filter(x => !x.backlog).find(x => x.id !== start)!;
  try {
    await payload(await other.context.request.post('/api/boards/' + board.id + '/move', {headers: other.headers, data:{version: board.version, issueIds:[issue.id], columnId:to.id}}), 200);
  } finally {await other.context.close();}
  await expect(page.locator('.board-cell[data-board-column="' + to.id + '"]').getByRole('article', {name:issue.key})).toBeVisible();
  await expect.soft(link(page, issue.key)).toBeFocused({timeout: 2000});
  await press(page, 'e');
  const panel = dialog(page, issue.key);
  await expect(panel).toBeVisible();
  const edit = page.getByRole('dialog', {name: 'Редактировать задачу', exact: true});
  await expect(edit).toBeVisible();
  await press(page, 'Escape', 'Escape');
  await expect(panel).toBeHidden();
  await expect(link(page, issue.key)).toBeFocused();
});

test('revoking membership closes the card and blocks assignment from its old keyboard selection', async ({page, browser, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const {project, issues, url} = await keyboardBoard(page.request, headers);
  const issue = issues[0]!;
  const projectPath = '/api/projects/' + project.id;
  const {context, userId} = await member(page, browser, baseURL!, headers, projectPath);
  try {
    const reader = await context.newPage();
    await projectEvents(reader, url);
    await expect(link(reader, issue.key)).toBeVisible();
    await press(reader, 'j', 'e');
    await expect(reader.getByRole('dialog', {name: 'Редактировать задачу', exact: true})).toBeVisible();
    await press(reader, 'Escape', 'Escape');
    await expect(link(reader, issue.key)).toBeFocused();
    await payload(await page.request.delete(projectPath + '/members/' + userId, {headers}), 204);
    await press(reader, 'i');
    await expect(link(reader, issue.key)).toHaveCount(0);
    await expect(dialog(reader, issue.key)).toHaveCount(0);
    const hidden = await payload(await context.request.get('/api/issues/' + issue.key), 404);
    const missing = await payload(await context.request.get('/api/issues/' + issue.key.replace(/-\d+$/, '-99999')), 404);
    expect(hidden).toEqual(missing);
    expect((await payload<Issue>(await page.request.get('/api/issues/' + issue.key), 200)).assigneeId).toBeNull();
  } finally {
    await context.close();
  }
});

test('group keyboard rank rejects a concurrent column change by another account', async ({page, browser, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const {project: {id}, board, issues, url} = await keyboardBoard(page.request, headers);
  const [issue, peer] = issues.slice(1) as [Issue, Issue];
  const other = await member(page, browser, baseURL!, headers, '/api/projects/' + id);
  try {
    await page.goto(url);
    for (const card of [issue, peer])
      await page.getByRole('article', {name: card.key, exact: true}).getByRole('checkbox').check();
    await link(page, peer.key).focus();
    const to = board.columns.find(column => !column.backlog && !column.statusIds.includes(issue.statusId))!;
    let remoteStatus: number | undefined;
    const movePath = '**/api/boards/' + board.id + '/move';
    await page.route(movePath, async route => {
      remoteStatus = (await other.context.request.post('/api/boards/' + board.id + '/move', {
        headers: other.headers, data: {version: board.version, issueIds: [issue.id], columnId: to.id},
      })).status();
      await route.continue();
    }, {times: 1});
    const shortcutResponse = page.waitForResponse(movePath);
    await press(page, 's', 't');
    const shortcut = await shortcutResponse;
    expect(remoteStatus).toBe(200);
    expect(shortcut.request().postDataJSON().issueIds).toEqual(expect.arrayContaining([issue.id, peer.id]));
    expect(shortcut.status()).toBe(409);
    expect(await shortcut.json()).toEqual({error: {code: 'BOARD_RANK_STALE', message: expect.any(String)}});
    const current = await payload<Issue>(await page.request.get('/api/issues/' + issue.key), 200);
    expect(current.statusId).toBe(to.statusIds[0]);
    await expect(page.getByRole('alert').filter({hasText: 'Положение задач изменилось'})).toBeVisible();
  } finally {await other.context.close();}
});

test('board rank shortcuts keep the selected group and take priority over Share', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const {board, url} = await keyboardBoard(page.request, headers);
  await page.goto(url);
  const cards = page.locator('[data-board-card]');
  await expect(cards).toHaveCount(3);
  const ordered = await cards.evaluateAll(items => items.map(item => ({
    id:item.getAttribute('data-board-card'), key:item.getAttribute('aria-label'),
  })));
  const selected = ordered.slice(1);
  for (const {key} of selected)
    await page.getByRole('article', {name:key!, exact:true}).getByRole('checkbox').check();
  await link(page, selected[1]!.key!).focus();
  const rankResponse = page.waitForResponse(r => r.url().endsWith('/api/boards/' + board.id + '/move') && r.request().method() === 'POST');
  await press(page,'s','t');
  const moved = await rankResponse;
  const rankedIds = moved.request().postDataJSON().issueIds;
  expect.soft(rankedIds.sort(), 'rank keeps the selected group').toEqual(selected.map(item => item.id).sort());
  await expect(page.getByRole('status').filter({hasText:'Задачи перемещены.'})).toHaveCount(1);
  await link(page, selected[1]!.key!).focus();
  await press(page,'t');
  const panel = dialog(page, selected[1]!.key!);
  await expect(panel).toBeVisible();
  await expect(panel.getByRole('button', {name:'Отметить блокер'})).toBeVisible();
  const bottom = page.waitForResponse(r => r.url().endsWith('/api/boards/' + board.id + '/move') && r.request().method() === 'POST', {timeout: 3000}).catch(() => undefined);
  await press(page,'s','b');
  expect((await bottom)?.status()).toBe(200);
  await expect(page.getByRole('status').filter({hasText: 'Задачи перемещены.'})).toHaveCount(1);
  await expect(cards).toHaveCount(3);
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  const share = page.getByRole('dialog', {name: 'Поделиться'});
  await panel.focus();
  await press(page, 's');
  await expect(share).toBeVisible();
});

for (const hasAssignee of [true, false]) test('assign-only shortcuts on the list and board ' +
  (hasAssignee ? 'work with an assignee field' : 'respect an edit screen without an assignee field'),
async ({page, browser, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const {project: {id}, issues, url} = await keyboardBoard(page.request, headers);
  const issue = issues[0]!;
  const {context} = await member(page,browser,baseURL!,headers,'/api/projects/' + id);
  try {
    const {scheme} = await payload<{scheme:{id:string}}>(await page.request.get('/api/projects/' + id + '/permissions'), 200);
    const copy = await payload<{id:string;version:number}>(await page.request.post('/api/permissions/schemes', {
      headers, data:{name:'Назначение без редактирования ' + issue.key, sourceId:scheme.id},
    }), 201);
    await payload(await page.request.patch('/api/permissions/schemes/' + copy.id, {
      headers, data:{version:copy.version, rules:{'issue.edit':['role:admin'], 'issue.assign':['role:admin','role:member']}},
    }), 200);
    await payload(await page.request.put('/api/projects/' + id + '/permissions', {headers, data:{schemeId:copy.id}}), 200);
    if (!hasAssignee) {
      async function createScreenEntry(path: string, data: object) {
        return payload<{id: string}>(await page.request.post('/api/admin/screens/' + path, {headers,
          data: {...data, name: 'Проверка экрана ' + issue.key, description: ''}}), 201);
      }
      const screen = await createScreenEntry('screens', {tabs: [{id: randomUUID(), name: 'Детали', fields: ['title']}], required: ['title']});
      const operations = await createScreenEntry('screen-schemes', {defaultScreenId: screen.id});
      const scheme = await createScreenEntry('type-screen-schemes', {defaultSchemeId: operations.id, mappings: []});
      await payload(await page.request.put('/api/projects/' + id + '/screens/scheme', {headers, data: {schemeId: scheme.id, version: 0}}), 200);
    }
    const data = await payload<Issue>(await context.request.get('/api/issues/' + issue.key), 200);
    expect(data.actions).toContain('issue.assign');
    expect(data.actions).not.toContain('issue.edit');
    const active = await context.newPage();
    const editor = active.getByRole('dialog',{name:'Редактировать задачу', exact:true});
    const assignment = active.getByRole('dialog',{name:'Назначить исполнителя'});
    const screens = active.waitForResponse(response => response.ok() &&
      new URL(response.url()).pathname === '/api/issues/' + issue.key + '/screens');
    await active.goto('/projects/' + id + '/issues?issue=' + issue.key);
    await expect(active.getByRole('heading', {name:issue.title})).toBeVisible();
    await screens;
    if (hasAssignee) await expect(active.getByRole('button',{name:'Редактировать задачу', exact:true})).toBeVisible();
    await press(active,'e');
    if (hasAssignee) {
      await expect(editor).toBeVisible();
    } else {
      await expect(editor).toBeHidden();
      await press(active, 'a');
      await expect(assignment).toBeHidden();
    }
    for (const [key, modal] of [['e', editor], ['a', assignment]] as const) {
      await active.goto(url);
      const card = link(active, issue.key);
      await card.focus();
      await press(active, key);
      if (hasAssignee) {
        await expect(modal).toBeVisible();
      } else {
        await expect(card).toBeFocused();
        await expect(dialog(active, issue.key)).toBeHidden();
        await expect(modal).toBeHidden();
      }
    }
  } finally {await context.close();}
});

async function scrumBacklog(page: Page, project: Project) {
  const boards = await payload<{items: Board[]}>(await page.request.get('/api/projects/' + project.id + '/boards'), 200);
  const board = boards.items.find(item => item.kind === 'scrum')!;
  const active = '/projects/' + project.id + '/boards?board=' + board.id;
  return {board, active, url: active + '&view=backlog'};
}

test('opening a board issue with o works while details are loading', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const {issues: [issue], url} = await kanban(page.request, headers, ['Сверить накладную перед отгрузкой']);
  const path = '**/api/issues/' + issue!.key;
  const gate = holdRequest();
  const loading = page.waitForRequest(path);
  await page.route(path, async route => {
    await gate.pending;
    await route.abort();
  }, {times: 1});
  try {
    await page.goto(url);
    await link(page, issue!.key).focus();
    await press(page, 't');
    await loading;
    const panel = dialog(page, issue!.key);
    await expect(panel.getByRole('link', {name: 'Открыть страницу'})).toBeVisible();
    await press(page, 'o');
    await expect(page).toHaveURL('/browse/' + issue!.key, {timeout: 3000});
  } finally {
    gate.release();
    await page.unrouteAll({behavior: 'wait'});
  }
});

for (const view of ['board', 'backlog'] as const) {
  test(view + ' announces a second rank shortcut while a move is pending', async ({page, baseURL, administrator}) => {
    const headers = await signIn(page.request, administrator, baseURL!);
    const {board, project, url} = await keyboardBoard(page.request, headers);
    const destination = view === 'backlog' ? await scrumBacklog(page, project) : {board, url};
    const movePath = '**/api/boards/' + destination.board.id + '/move';
    const gate = holdRequest();
    await page.route(movePath, async route => {
      await gate.pending;
      await route.continue();
    }, {times: 1});
    const rows = page.locator(view === 'board' ? '[data-board-card-link]' : '.backlog-issue-link');
    const completed = page.getByRole('status').filter({hasText: view === 'board' ? 'Задачи перемещены.' : 'Порядок задач обновлён'});
    const rejected = page.getByRole('status').filter({hasText: 'Дождитесь завершения текущего переноса'});
    let targetHref: string | null;
    try {
      await page.goto(destination.url);
      await expect(rows).toHaveCount(3);
      targetHref = await rows.last().getAttribute('href');
      await rows.last().focus();
      const started = page.waitForRequest(movePath);
      await press(page, 's', 't');
      await started;
      if (view === 'board') {
        await expect(rows.first()).toHaveAttribute('href', targetHref!);
        await expect(rows.first()).toBeFocused();
      }
      await press(page, 's', 'b');
      await expect(rejected).toBeVisible({timeout: 3000});
    } finally {
      gate.release();
      await page.unrouteAll({behavior: 'wait'});
    }
    await expect(completed).toHaveCount(1);
    await expect(rows.first()).toHaveAttribute('href', targetHref!);
    if (view === 'board') await expect(rows.first()).toBeFocused();
    else await rows.first().focus();
    const retried = page.waitForResponse(movePath);
    await press(page, 's', 'b');
    expect((await retried).status()).toBe(200);
    await expect(rejected).toBeHidden();
    await expect(rows.last()).toHaveAttribute('href', targetHref!);
  });
}

test('backlog keyboard rank rejects a concurrent move into a sprint', async ({page, browser, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const {project, issues} = await keyboardBoard(page.request, headers);
  const {board, url} = await scrumBacklog(page, project);
  const boardPath = '/api/boards/' + board.id;
  const sprint = await payload<{id: string}>(await page.request.post(boardPath + '/sprints', {
    headers, data: {name: 'Подготовка склада к отгрузке'},
  }), 201);
  const current = await payload<Board>(await page.request.get(boardPath), 200);
  const other = await member(page, browser, baseURL!, headers, '/api/projects/' + project.id);
  try {
    const issue = issues[0]!;
    await page.goto(url);
    await page.locator('[data-backlog-issue="' + issue.id + '"] .backlog-issue-link').focus();
    const movePath = '**' + boardPath + '/move';
    let remoteStatus: number | undefined;
    await page.route(movePath, async route => {
      remoteStatus = (await other.context.request.post(boardPath + '/move', {
        headers: other.headers, data: {version: current.version, issueIds: [issue.id], sprintId: sprint.id},
      })).status();
      await route.continue();
    }, {times: 1});
    const response = page.waitForResponse(movePath);
    await press(page, 's', 'b');
    const shortcut = await response;
    expect(remoteStatus).toBe(200);
    expect(shortcut.status()).toBe(409);
    expect(await shortcut.json()).toEqual({error: {code: 'BOARD_RANK_STALE', message: expect.any(String)}});
    const sprintCards = await payload<{items: BoardIssue[]}>(await page.request.get(boardPath + '/cards?view=backlog&sprintId=' + sprint.id), 200);
    expect(sprintCards.items.map(card => card.id)).toContain(issue.id);
  } finally {await other.context.close();}
});

test('backlog keyboard opens details, assigns to self and returns from reports', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const {project} = await keyboardBoard(page.request, headers);
  const backlog = await scrumBacklog(page, project);
  await page.goto(backlog.url);
  const first = page.locator('.backlog-issue-link').first();
  await expect(first).toBeVisible();
  const key = await first.locator('code').innerText();
  await press(page, 'j', 't');
  const panel = dialog(page, key);
  await expect.soft(panel).toBeVisible({timeout: 2000});
  const assignment = page.waitForResponse(response => response.request().method() === 'PATCH' &&
    new URL(response.url()).pathname === '/api/issues/' + key);
  await press(page, 'i');
  const updated = await assignment;
  expect(updated.status(), await updated.text()).toBe(200);
  expect.soft((await payload<Issue>(await page.request.get('/api/issues/' + key), 200)).assignee?.name,
    'assigns the backlog issue to the current account').toBe(administrator.name);
  if (await panel.isVisible()) await press(page, 't');
  await press(page, '3');
  await expect(page).toHaveURL(new RegExp('/reports\\?.*board=' + backlog.board.id));
  await expect(page.getByRole('combobox', {name: 'Доска', exact: true})).toHaveValue(backlog.board.id);
  await press(page, '1');
  await expect(page).toHaveURL(backlog.url, {timeout: 4000});
  await expect(first).toBeVisible();
  await press(page, '2');
  await expect(page).toHaveURL(backlog.active);
  await expect(page.locator('.agile-view-toggle')).toBeVisible();
  await press(page, '3');
  await expect(page.getByRole('combobox', {name: 'Доска', exact: true})).toHaveValue(backlog.board.id);
  await press(page, '2');
  await expect(page).toHaveURL(backlog.active);
});

test('backlog rank shortcuts move the selected rows together in their section', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const {project} = await keyboardBoard(page.request, headers);
  const {board, url} = await scrumBacklog(page, project);
  await page.goto(url);
  const rows = page.locator('[data-backlog-issue]');
  await expect(rows).toHaveCount(3);
  const rowIds = () => rows.evaluateAll(items => items.map(item => item.getAttribute('data-backlog-issue')));
  const ids = await rowIds();
  const group = ids.slice(1);
  const row = (id: string | null) => page.locator('[data-backlog-issue="' + id + '"]');
  async function moveSelection(edge: 't' | 'b') {
    for (const id of group) await row(id).getByRole('checkbox').check();
    await row(group[0]!).locator('.backlog-issue-link').focus();
    const response = page.waitForResponse(r => r.url().endsWith('/api/boards/' + board.id + '/move') && r.request().method() === 'POST');
    await press(page, 's', edge);
    const moved = await response;
    expect(moved.status()).toBe(200);
    expect(moved.request().postDataJSON().issueIds).toEqual(group);
  }
  await moveSelection('t');
  await expect.poll(rowIds).toEqual([...group, ids[0]]);
  await expect(page.getByRole('status').filter({hasText: 'Порядок задач обновлён'})).toHaveCount(1);
  for (const id of group) await expect(row(id).getByRole('checkbox')).not.toBeChecked();
  await moveSelection('b');
  await expect.poll(rowIds).toEqual(ids);
});

test('backlog help includes presentation and all three modes are announced', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const {project} = await keyboardBoard(page.request, headers);
  const {url} = await scrumBacklog(page, project);
  await page.goto(url);
  await expect(page.locator('.backlog-issue-link').first()).toBeVisible();
  await press(page, 'Shift+Slash');
  const help = page.getByRole('dialog', {name: 'Горячие клавиши'});
  const section = help.locator('section').filter({has: page.getByRole('heading', {name: 'Бэклог', exact: true})});
  await expect.soft(section.getByText('Режим презентации', {exact: true})).toBeVisible({timeout: 2000});
  await press(page, 'Escape');
  for (const mode of ['панели скрыты', 'повышенный контраст', 'обычный вид']) {
    await press(page, 'z');
    await expect.soft(page.getByRole('status').filter({hasText: 'Режим презентации: ' + mode + '.'})).toHaveCount(1, {timeout: 2000});
  }
});

test('board detail words stay intact and keyboard help scrolls all the way on mobile', async ({page, baseURL, administrator}, info) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const {issues, url} = await keyboardBoard(page.request, headers);
  const issue = issues[0]!;
  await page.setViewportSize({width: 1440, height: 900});
  await page.goto(url);
  await expect(link(page, issue.key)).toBeVisible();
  await press(page, 'j', 't');
  const panel = dialog(page, issue.key);
  await expect(panel.getByRole('heading', {name: issue.title})).toBeVisible();
  const priority = panel.locator('.issue-detail-row dd').getByText('Средний', {exact: true}).first();
  await expect(priority).toBeVisible();
  const lines = await priority.evaluate(element => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.textContent?.trim() !== 'Средний') continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      return new Set([...range.getClientRects()].filter(rect => rect.width > 0).map(rect => rect.top)).size;
    }
    return 0;
  });
  expect.soft(lines).toBe(1);

  for (const theme of ['light', 'dark']) {
    await payload(await page.request.patch('/api/profile', {headers, data: {theme}}), 200);
    for (const width of [1440, 390]) {
      await page.setViewportSize({width, height: width === 390 ? 700 : 900});
      await page.goto(url);
      await expect(link(page, issue.key)).toBeVisible();
      await press(page, 'j', 't');
      await expect(panel.getByRole('heading', {name: issue.title})).toBeVisible();
      await expect(panel.getByText('Загрузка…', {exact: true})).toHaveCount(0);
      await saveEvidenceScreenshot(page, join('keyboard', basename(info.outputDir), 'panel-' + theme + '-' + width + '.png'));
      await press(page, 'Shift+Slash');
      const help = page.getByRole('dialog', {name: 'Горячие клавиши'});
      await expect(help).toBeVisible();
      await saveEvidenceScreenshot(page, join('keyboard', basename(info.outputDir), 'help-' + theme + '-' + width + '.png'));
      if (width === 390) {
        const content = help.locator('.keyboard-help');
        const last = content.locator('section:last-child dd').last();
        await expect(help.getByRole('checkbox', {name: 'Горячие клавиши включены'})).toBeFocused();
        await page.keyboard.press('Shift+Tab');
        await page.keyboard.press('End');
        await expect.soft(last).toBeInViewport({ratio: 1, timeout: 2000});
        await expect.soft(content).toBeFocused({timeout: 2000});
        await saveEvidenceScreenshot(page, join('keyboard', basename(info.outputDir), 'help-end-' + theme + '-' + width + '.png'));
        const bottom = await last.boundingBox();
        const dialogBox = await help.boundingBox();
        expect.soft(bottom && dialogBox && bottom.y + bottom.height <= dialogBox.y + dialogBox.height).toBe(true);
      }
    }
  }
});
