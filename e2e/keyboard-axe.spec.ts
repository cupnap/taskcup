import {screenshotBuffer} from './screenshots';
import { AxeBuilder } from '@axe-core/playwright';
import type { Locator, Page, TestInfo } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { expect, projectKey, signIn, test } from './fixtures';

const wcag21AA = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
const projectName = 'Инвентаризация архивного фонда';

// Axe reports text contrast. The visible boundary of an empty field is also
// required to identify the control under WCAG 2.1 SC 1.4.11.
async function fieldBoundaryContrast(field: Locator) {
  return field.evaluate(node => {
    const style = getComputedStyle(node);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d')!;
    function luminance(color: string) {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      const [red, green, blue] = Array.from(context.getImageData(0, 0, 1, 1).data, channel => {
        const value = channel / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * red! + 0.7152 * green! + 0.0722 * blue!;
    }
    const border = luminance(style.borderTopColor);
    const fill = luminance(style.backgroundColor);
    return (Math.max(border, fill) + 0.05) / (Math.min(border, fill) + 0.05);
  });
}

async function scan(page: Page, info: TestInfo, name: string) {
  const {violations, incomplete} = await new AxeBuilder({page}).withTags(wcag21AA).analyze();
  function findings(rules: typeof violations) {
    return rules.map(rule => ({
      rule: rule.id, help: rule.help, reference: rule.helpUrl,
      nodes: rule.nodes.map(node => ({target: node.target, reason: node.failureSummary})),
    }));
  }
  const issues = findings(violations);
  const report = info.outputPath(name + '-axe.json');
  await writeFile(report, JSON.stringify({violations: issues, review: findings(incomplete)}, null, 2));
  await info.attach(name + '-axe', {path: report, contentType: 'application/json'});
  expect.soft(issues, name + ' WCAG 2.1 AA').toEqual([]);
}

async function createIssue(page: Page, headers: Record<string, string>) {
  const projectResponse = await page.request.post('/api/projects', {
    headers, data: {name: projectName, key: projectKey('WC')},
  });
  expect(projectResponse.status(), await projectResponse.text()).toBe(201);
  const {id} = await projectResponse.json() as {id: string};
  const title = 'Сверить опись поступлений с бумажным журналом';
  const issueResponse = await page.request.post('/api/projects/' + id + '/issues', {headers, data: {title}});
  expect(issueResponse.status(), await issueResponse.text()).toBe(201);
  const {key} = await issueResponse.json() as {key: string};
  return {id, key, title};
}

async function createBoard(page: Page, headers: Record<string, string>, project: string, kind: 'kanban' | 'scrum') {
  const response = await page.request.post('/api' + project + '/boards', {
    headers, data: {name: kind === 'scrum' ? 'План сверки описей' : 'Обработка фонда', kind},
  });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json() as {id: string}).id;
}

test('WCAG 2.1 AA on sign-in in light and dark themes', async ({page}, info) => {
  await page.goto('/login');
  await expect(page.getByRole('textbox', {name: 'Электронная почта'})).toBeVisible();
  await expect.soft(page).toHaveTitle('Войти — Taskcup');
  for (const [width, colorScheme] of [[1440, 'light'], [390, 'dark']] as const) {
    await page.setViewportSize({width, height: 900});
    await page.emulateMedia({colorScheme, reducedMotion: 'reduce'});
    await scan(page, info, 'login-' + width + '-' + colorScheme);
    const email = page.getByRole('textbox', {name: 'Электронная почта'});
    expect.soft(await fieldBoundaryContrast(email), colorScheme + ' field boundary contrast').toBeGreaterThanOrEqual(3);
  }
});

test('WCAG 2.1 AA across workspace, issue, search, boards and administration', async ({page, baseURL, administrator}, info) => {
  test.slow();
  const headers = await signIn(page.request, administrator, baseURL!);
  const {id, key, title} = await createIssue(page, headers);
  const project = '/projects/' + id;
  const [kanban, scrum] = await Promise.all([createBoard(page, headers, project, 'kanban'), createBoard(page, headers, project, 'scrum')]);
  const dashboardName = 'Обзор инвентаризации архивного фонда';
  const dashboardResponse = await page.request.post('/api/dashboards', {
    headers, data: {name: dashboardName, columns: 1, widgets: []},
  });
  expect(dashboardResponse.status(), await dashboardResponse.text()).toBe(201);
  const dashboard = await dashboardResponse.json() as {id: string};
  const screens = [
    {name: 'projects', path: '/projects', title: 'Проекты', ready: () => page.getByRole('table').locator('a[href="' + project + '"]')},
    {name: 'issue-list', path: project + '/issues', title: 'Задачи · ' + projectName, ready: () => page.getByRole('table').getByText(title)},
    {name: 'issue', path: '/browse/' + key, title: key + ' · ' + title, ready: () => page.getByRole('heading', {name: title})},
    {name: 'search', path: '/search', title: 'Поиск задач', ready: () => page.getByRole('heading', {name: 'Поиск задач', exact: true})},
    {name: 'board-directory', path: '/boards', title: 'Доски', ready: () => page.getByRole('link', {name: 'Обработка фонда', exact: true})},
    {name: 'board', path: '/boards/' + kanban, title: 'Обработка фонда', ready: () => page.getByRole('article', {name: key, exact: true})},
    {name: 'backlog', path: '/boards/' + scrum + '?view=backlog', title: 'План сверки описей', ready: () => page.locator('.backlog-issue-link').filter({hasText: title})},
    {name: 'dashboards', path: '/dashboards/' + dashboard.id, title: dashboardName, ready: () => page.getByRole('heading', {name: dashboardName, exact: true})},
    {name: 'profile', path: '/profile', title: 'Профиль', ready: () => page.getByRole('heading', {name: 'Профиль', exact: true})},
    {name: 'administration', path: '/admin/users', title: 'Пользователи', ready: () => page.getByRole('heading', {name: 'Пользователи', exact: true})},
  ];
  for (const screen of screens) await test.step(screen.name, async () => {
    await page.goto(screen.path);
    await expect(screen.ready()).toBeVisible();
    await expect.soft(page).toHaveTitle(screen.title + ' — Taskcup', {timeout: 2000});
    await scan(page, info, screen.name);
    if (screen.name === 'search')
      expect.soft(await fieldBoundaryContrast(page.locator('.query-input-wrap')), 'TQL field boundary contrast').toBeGreaterThanOrEqual(3);
  });
});

test('WCAG 2.1 AA for keyboard help, command palette, issue operations and administration search', async ({page, baseURL, administrator}, info) => {
  test.slow();
  const headers = await signIn(page.request, administrator, baseURL!);
  const {key, title} = await createIssue(page, headers);
  await page.goto('/browse/' + key);
  await expect(page.getByRole('heading', {name: title})).toBeVisible();
  for (const [width, colorScheme] of [[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark']] as const) {
    await page.setViewportSize({width, height: 900});
    await page.emulateMedia({colorScheme, reducedMotion: 'reduce'});
    for (const [name, ...keys] of [
      ['Горячие клавиши', 'Shift+Slash'],
      ['Палитра команд', 'Control+k'],
      ['Операции с задачей', 'Period'],
      ['Поиск по администрированию', 'g', 'g'],
    ] as const) {
      for (const key of keys) await page.keyboard.press(key);
      const dialog = page.getByRole('dialog', {name});
      await expect(dialog).toBeVisible();
      await scan(page, info, name + '-' + width + '-' + colorScheme);
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
    }
  }
  await page.keyboard.press('Shift+Slash');
  await page.getByRole('checkbox', {name: 'Повышенный контраст', exact: true}).check();
  await expect(page.locator('html')).toHaveAttribute('data-contrast', 'more');
  await scan(page, info, 'help-390-dark-increased-contrast');
});

test('the issue editor exposes suggestions and resizes images with accessible keyboard controls', async ({page, baseURL, administrator}, info) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const {key} = await createIssue(page, headers);
  await page.goto('/browse/' + key);
  await page.getByRole('button', {name: 'Изменить поле «Описание»'}).click();
  const editor = page.getByRole('textbox', {name: 'Описание', exact: true});
  const suggestions = page.getByRole('listbox', {name: 'Элементы для вставки'});
  await editor.pressSequentially('/');
  await expect(suggestions).toBeVisible();
  await expect.soft(editor).not.toHaveAttribute('aria-expanded', 'true');
  await scan(page, info, 'editor-suggestions');
  const firstOption = await suggestions.getAttribute('aria-activedescendant');
  await suggestions.press('ArrowDown');
  await expect(suggestions).not.toHaveAttribute('aria-activedescendant', firstOption ?? '');
  await editor.focus();
  await editor.pressSequentially('несуществующийблок');
  await expect(page.getByRole('status').filter({hasText: 'Ничего не найдено'})).toBeVisible();
  await expect.soft(suggestions).toHaveCount(0);
  await editor.press('Escape');
  const image = await screenshotBuffer(page, {animations: 'disabled'});
  const [uploaded] = await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/attachments') && response.request().method() === 'POST'),
    page.locator('.issue-description .rt-editor input[type=file]').setInputFiles({
      name: 'Фрагмент описи.png', mimeType: 'image/png', buffer: image,
    }),
  ]);
  expect(uploaded.status()).toBe(201);
  await expect(page.getByRole('button', {name: /^Фрагмент описи\.png(?:\s|$)/})).toBeVisible();
  await expect(page.locator('.rt-media-handle')).toBeAttached();
  await editor.press('Tab');
  await scan(page, info, 'editor-image-resize');
  const width = page.getByRole('slider', {name: 'Изменить ширину картинки'});
  await expect(width).toHaveAttribute('aria-valuenow', '100');
  await expect(width).toBeFocused();
  await width.press('ArrowLeft');
  await expect(width).toHaveAttribute('aria-valuenow', '95');
  await width.press('Home');
  await expect(width).toHaveAttribute('aria-valuenow', '5');
  await width.press('End');
  await expect(width).toHaveAttribute('aria-valuenow', '100');
  await expect(width).toBeFocused();
});

test('skip link moves keyboard focus from the shell to main content', async ({page, baseURL, administrator}) => {
  await signIn(page.request, administrator, baseURL!);
  await page.goto('/projects');
  await expect(page.getByRole('heading', {name: 'Проекты', exact: true})).toBeVisible();
  await page.keyboard.press('Tab');
  const skip = page.getByRole('link', {name: 'Перейти к содержимому'});
  await expect(skip).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('main')).toBeFocused();
});

test('browser tab titles follow in-app navigation', async ({page, baseURL, administrator}) => {
  await signIn(page.request, administrator, baseURL!);
  await page.goto('/projects');
  await expect.soft(page).toHaveTitle('Проекты — Taskcup');
  await page.locator('.user-menu summary').press('Enter');
  await page.getByRole('link', {name: 'Профиль', exact: true}).click();
  await expect(page).toHaveTitle('Профиль — Taskcup');
});
