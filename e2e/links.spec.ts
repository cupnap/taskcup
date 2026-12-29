import type {APIResponse, Page as BrowserPage} from '@playwright/test';
import {readFile} from 'node:fs/promises';
import type {ExternalLink, Issue, Page, Project} from '../packages/shared/src';
import {captureScreen} from './screen-audit';
import {expect, projectKey, signIn, test} from './fixtures';
import {openProjectSection} from './project-navigation';

test.use({locale: 'ru-RU'});

async function fixture(page: BrowserPage, baseURL: string, administrator: Parameters<typeof signIn>[1]) {
  const origin = new URL(baseURL).origin;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const headers = await signIn(page.request, administrator, baseURL);
  await expect(await page.request.patch('/api/profile', {headers, data: {
    name: administrator.name, language: 'ru', theme: 'system',
  }})).toBeOK();
  const project = await parse<Project>(await page.request.post('/api/projects', {
    headers, data: {key: projectKey('LNK'), name: 'Северный склад и доставка'},
  }), 201);
  return {headers, project};
}

async function parse<T>(response: APIResponse, status: number) {
  const text = await response.text();
  expect(response.status(), text).toBe(status);
  return JSON.parse(text) as T;
}

async function editLink(page: BrowserPage, open: string, title: string, url: string, display?: string) {
  const button = page.getByRole('button', {name: open, exact: true});
  await button.press('Enter');
  const dialog = page.getByRole('dialog', {name: open, exact: true});
  const urlInput = dialog.getByRole('textbox', {name: 'Адрес ссылки'});
  await expect(urlInput).toBeFocused();
  await urlInput.fill(url);
  await dialog.getByRole('textbox', {name: 'Название ссылки'}).fill(title);
  if (display) await dialog.getByLabel('Вид ссылки').selectOption(display);
  return dialog;
}

test('project pages use keyboard entry and protect against saving a stale form', async ({page, baseURL, administrator}) => {
  test.setTimeout(120_000);
  const {project, headers} = await fixture(page, baseURL!, administrator);
  const title = 'Регламент приёмки грузов на северном терминале';
  const url = 'https://wiki.example.test/pages/north-terminal';
  await page.goto('/projects/' + project.id);
  await openProjectSection(page, 'Страницы');
  await expect(page.getByRole('heading', {name: 'Страницы', exact: true})).toBeVisible();
  await expect(page.getByRole('heading', {name: 'Страниц пока нет'})).toBeVisible();
  await captureScreen(page, 'links', 'pages-empty');
  let dialog = await editLink(page, 'Добавить страницу', title, url);
  await captureScreen(page, 'links', 'pages-create');
  await dialog.getByRole('button', {name: 'Сохранить', exact: true}).click();
  await expect(dialog).toBeHidden();
  const link = page.getByRole('link', {name: title});
  await expect(link).toHaveAttribute('href', url);
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  await captureScreen(page, 'links', 'pages-list');

  const path = '/api/projects/' + project.id + '/pages';
  const entry = (await parse<Page<ExternalLink>>(await page.request.get(path), 200)).items[0]!;
  const button = page.getByRole('button', {name: 'Изменить ссылку «' + title + '»', exact: true});
  await button.click();
  dialog = page.getByRole('dialog', {name: 'Изменить ссылку'});
  const replacement = 'Регламент приёмки с проверкой пломб';
  await expect(await page.request.put(path + '/' + entry.id, {headers, data: {
    title: replacement, url, display: 'card', kind: 'page', version: entry.version,
  }})).toBeOK();
  await dialog.getByRole('textbox', {name: 'Название ссылки'}).fill('Устаревшая редакция');
  await dialog.getByRole('button', {name: 'Сохранить', exact: true}).click();
  await expect(dialog.getByRole('alert')).toHaveText(/ссылк.*изменил/i);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('link', {name: replacement})).toBeVisible();
  await expect(page.getByRole('button', {name: 'Добавить страницу'})).toBeFocused();
  const remove = page.getByRole('button', {name: 'Удалить ссылку «' + replacement + '»', exact: true});
  await remove.click();
  await page.getByRole('dialog', {name: 'Удалить ссылку'}).getByRole('button', {name: 'Удалить', exact: true}).click();
  await expect(page.getByRole('heading', {name: 'Страниц пока нет'})).toBeVisible();
});

test('issue pages and designs have keyboard tabs and supported embeds load only on demand', async ({page, baseURL, administrator}) => {
  test.setTimeout(120_000);
  const {project, headers} = await fixture(page, baseURL!, administrator);
  const issue = await parse<Issue>(await page.request.post('/api/projects/' + project.id + '/issues', {
    headers, data: {title: 'Согласовать схему приёмки на складе'},
  }), 201);
  await page.goto('/browse/' + issue.key);
  const links = page.getByRole('tab', {name: 'Ссылки и страницы'});
  const designs = page.getByRole('tab', {name: 'Макеты'});
  await expect(links).toHaveAttribute('aria-selected', 'true');
  const docs = await editLink(page, 'Добавить внешнюю ссылку', 'Схема приёмки', 'https://wiki.example.test/pages/warehouse');
  await docs.getByLabel('Тип ссылки').selectOption('page');
  await docs.getByRole('button', {name: 'Сохранить', exact: true}).click();
  await expect(page.getByRole('link', {name: 'Схема приёмки'})).toBeVisible();
  await captureScreen(page, 'links', 'issue-pages');
  await links.press('ArrowRight');
  await expect(designs).toBeFocused();
  await expect(designs).toHaveAttribute('aria-selected', 'true');
  const design = await editLink(page, 'Добавить макет', 'Макет автоматизации приёмки', 'https://www.figma.com/design/Ab12Cd34Ef/Ship?node-id=1-2', 'embed');
  await captureScreen(page, 'links', 'design-create');
  await design.getByRole('button', {name: 'Сохранить', exact: true}).click();
  const section = page.getByRole('tabpanel', {name: 'Макеты'});
  const frame = section.locator('iframe');
  await expect(frame).toHaveCount(0);
  await expect(section.getByRole('link', {name: 'Макет автоматизации приёмки'})).toHaveAttribute('target', '_blank');
  await captureScreen(page, 'links', 'designs');
  const providerRequest = page.waitForRequest(request => new URL(request.url()).origin === 'https://embed.figma.com');
  await section.getByRole('button', {name: 'Загрузить встраивание'}).click();
  await expect(frame).toHaveAttribute('src', '/api/links/embed-frame');
  await expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer');
  const nested = section.frameLocator('iframe').locator('iframe');
  await expect(nested).toHaveAttribute('src', /^https:\/\/embed\.figma\.com\/design\//);
  await expect(nested).toHaveAttribute('sandbox', 'allow-scripts allow-same-origin');
  const provider = await providerRequest;
  expect(provider.headers().referer).toBeUndefined();
  // The fixture aborts all external requests after the browser applies its CSP and referrer policy.
  expect(await provider.response()).toBeNull();
  await section.getByRole('button', {name: 'Скрыть встраивание'}).click();
  await expect(frame).toHaveCount(0);
});

test('search results can create a spreadsheet feed and revoke its one-time URL', async ({page, baseURL, administrator}) => {
  test.setTimeout(120_000);
  const {project, headers} = await fixture(page, baseURL!, administrator);
  const title = 'Проверить маркировку грузов';
  await parse<Issue>(await page.request.post('/api/projects/' + project.id + '/issues', {headers, data: {title}}), 201);
  const q = 'project = "' + project.key + '"';
  await page.goto('/search?' + new URLSearchParams({q, columns: 'key,title'}));
  await expect(page.getByRole('link', {name: title})).toBeVisible();
  await page.getByRole('link', {name: 'Подключить таблицу'}).click();
  let dialog = page.getByRole('dialog', {name: 'Создать подписку'});
  await expect(dialog.getByRole('textbox', {name: 'Запрос TQL'})).toHaveValue(q);
  await expect(dialog.getByRole('textbox', {name: 'Название подписки'})).toBeFocused();
  const feed = 'Еженедельный журнал приёмки';
  await dialog.getByRole('textbox', {name: 'Название подписки'}).fill(feed);
  await captureScreen(page, 'links', 'spreadsheet-create');
  await dialog.getByRole('button', {name: 'Создать подписку'}).click();
  dialog = page.getByRole('dialog', {name: 'Подписка создана'});
  const address = dialog.getByRole('textbox', {name: 'Секретный адрес подписки'});
  await expect(address).toBeVisible();
  const path = new URL(await address.inputValue()).pathname;
  expect(path).toBe('/api/links/spreadsheet.csv');
  await expect(dialog.getByRole('textbox', {name: 'Формула для Google Sheets'})).toHaveValue(/^=IMPORTDATA\("https?:\/\//);
  await dialog.getByRole('button', {name: 'Готово'}).click();
  await expect(address).toBeHidden();
  await expect(page.getByText(feed, {exact: true})).toBeVisible();
  await captureScreen(page, 'links', 'spreadsheets');
  await page.getByRole('button', {name: 'Отозвать подписку «' + feed + '»'}).click();
  await page.getByRole('dialog', {name: 'Отозвать подписку'}).getByRole('button', {name: 'Отозвать', exact: true}).click();
  await expect(page.getByRole('heading', {name: 'Подписок пока нет'})).toBeVisible();
});

test('calendar subscriptions are available under project settings', async ({page, baseURL, administrator}) => {
  test.setTimeout(120_000);
  const {project} = await fixture(page, baseURL!, administrator);
  await page.goto('/projects/' + project.id + '/settings');
  await page.getByRole('link', {name: 'Подписка на календарь'}).click();
  await expect(page.getByRole('heading', {name: 'Подписка на календарь'})).toBeVisible();
  await page.getByRole('button', {name: 'Создать подписку', exact: true}).click();
  const dialog = page.getByRole('dialog', {name: 'Создать подписку'});
  await dialog.getByRole('textbox', {name: 'Название подписки'}).fill('Календарь приёмки склада');
  await dialog.getByRole('spinbutton', {name: 'Дней вперёд'}).fill('180');
  await captureScreen(page, 'links', 'calendar-create');
  await dialog.getByRole('button', {name: 'Создать подписку'}).click();
  const created = page.getByRole('dialog', {name: 'Подписка создана'});
  const access = created.getByRole('textbox', {name: 'Секретный адрес подписки'});
  await expect(access).toBeVisible();
  expect(new URL(await access.inputValue()).pathname).toBe('/api/links/calendar.ics');
  await created.getByRole('button', {name: 'Готово'}).click();
  await expect(page.getByText('Календарь приёмки склада')).toBeVisible();
  await captureScreen(page, 'links', 'calendar');
});

test('integration templates prepare a project-scoped API request with a credential placeholder', async ({page, baseURL, administrator}) => {
  test.setTimeout(120_000);
  const {project} = await fixture(page, baseURL!, administrator);
  await page.goto('/integrations/templates');
  await page.getByLabel('Платформа').selectOption('n8n');
  await page.getByLabel('Проект', {exact: true}).selectOption(project.id);
  const code = page.getByLabel('Параметры запроса');
  await expect(code).toContainText(project.key);
  await expect(code).toContainText('Bearer <TASKCUP_API_TOKEN>');
  await captureScreen(page, 'links', 'templates');
  let download = page.waitForEvent('download');
  await page.getByRole('button', {name: 'Скачать сценарий n8n'}).click();
  const workflow = await download;
  expect(workflow.suggestedFilename()).toBe('taskcup-n8n-read-issues.json');
  expect(JSON.parse(await readFile(await workflow.path(), 'utf8'))).toMatchObject({
    active: false,
    nodes: [expect.anything(), {parameters: {url: expect.stringContaining(project.key), genericAuthType: 'httpHeaderAuth'}}],
  });
  await page.getByLabel('Платформа').selectOption('Make');
  download = page.waitForEvent('download');
  await page.getByRole('button', {name: 'Скачать сценарий Make'}).click();
  const blueprint = await download;
  expect(blueprint.suggestedFilename()).toBe('taskcup-make-read-issues.blueprint.json');
  expect(JSON.parse(await readFile(await blueprint.path(), 'utf8'))).toMatchObject({
    flow: [{module: 'http:ActionSendData', mapper: {url: expect.stringContaining(project.key), followRedirect: false}}],
    metadata: {scenario: {confidential: true}},
  });
  for (const provider of ['Zapier', 'Make', 'Workato', 'Power Automate']) {
    await page.getByLabel('Платформа').selectOption(provider);
    await expect(code).toContainText(project.key);
    await expect(page.getByRole('button', {name: 'Копировать запрос'})).toBeEnabled();
  }
});

test('administrators open internal hosts for link previews and set the preview budget', async ({page, baseURL, administrator}) => {
  test.setTimeout(120_000);
  const {headers} = await fixture(page, baseURL!, administrator);
  const saved = await parse<{version: number}>(await page.request.get('/api/admin/links/previews', {headers}), 200);
  await page.goto('/admin/links/previews');
  await expect(page.getByRole('heading', {name: 'Превью ссылок'})).toBeVisible();
  const hosts = page.getByRole('textbox', {name: 'Внутренние адреса для превью'});
  await hosts.fill('wiki.corp.example\n10.20.0.0/16');
  await page.getByRole('spinbutton', {name: 'Запросов превью в минуту'}).fill('60');
  await captureScreen(page, 'links', 'preview-settings');
  await page.getByRole('button', {name: 'Сохранить'}).click();
  await expect(page.getByText('Настройки превью сохранены')).toBeVisible();
  await hosts.fill('не адрес');
  await page.getByRole('button', {name: 'Сохранить'}).click();
  await expect(page.getByRole('alert')).toHaveText('Укажите имя хоста, IP-адрес или сеть CIDR, при необходимости с портом.');
  await captureScreen(page, 'links', 'preview-settings-error');
  const current = await parse<{version: number}>(await page.request.get('/api/admin/links/previews', {headers}), 200);
  expect(current.version).toBe(saved.version + 1);
  await parse(await page.request.put('/api/admin/links/previews', {headers,
    data: {internalHosts: [], fetchesPerMinute: 120, version: current.version}}), 200);
});
