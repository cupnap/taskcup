import {saveEvidenceScreenshot} from './screenshots';
import { type APIResponse, type Page } from '@playwright/test';
import type { Issue, IssueOptions, Project } from '../packages/shared/src';
import { expect, projectKey, signIn, test, uniqueEmail } from './fixtures';

test.use({locale: 'ru-RU'});

async function body<T>(response: APIResponse, status: number): Promise<T> {
  const text = await response.text();
  expect(response.status(), text).toBe(status);
  return JSON.parse(text) as T;
}

async function capture(page: Page, name: string) {
  const viewport = page.viewportSize();
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: width === 390 ? 844 : 960});
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({colorScheme: theme, reducedMotion: 'reduce'});
      await page.evaluate(() => document.fonts.ready);
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await saveEvidenceScreenshot(page, 'polish-' + name + '-' + width + '-' + theme + '.png');
    }
  }
  if (viewport) await page.setViewportSize(viewport);
  await page.emulateMedia({colorScheme: 'light'});
}

test('the login form links to password recovery', async ({page}) => {
  await page.goto('/login');
  await expect(page.getByRole('link', {name:'Забыли пароль?', exact:true})).toBeVisible();
  await capture(page, 'login');
});

test('the create form focuses the title and preserves the title and issue type when switching projects', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const first = await body<Project>(await page.request.post('/api/projects', {
    headers, data: {key: projectKey('SKL'), name: 'Ночной склад'},
  }), 201);
  const second = await body<Project>(await page.request.post('/api/projects', {
    headers, data: {key: projectKey('PKT'), name: 'Выдача заказов'},
  }), 201);
  const options = await body<IssueOptions>(await page.request.get('/api/projects/' + first.id + '/issue-options'), 200);
  const type = options.types.find(({epic}) => epic)!;
  await page.goto('/projects/' + first.id);
  await page.getByRole('button', {name: 'Создать задачу', exact: true}).click();
  const dialog = page.getByRole('dialog', {name: 'Создать задачу'});
  const title = dialog.getByLabel('Заголовок', {exact: true});
  const types = dialog.getByLabel('Тип', {exact: true});
  await expect(title).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(types).toBeFocused();
  const draft = 'Уточнить порядок выдачи возвратов при закрытии ночной смены';
  await title.fill(draft);
  await types.selectOption({label: type.name});
  await dialog.getByLabel('Проект', {exact: true}).selectOption(second.id);
  await expect(title).toHaveValue(draft);
  await expect(title).toBeFocused();
  await expect(types.locator('option:checked')).toHaveText(type.name);
  await capture(page, 'create-issue');
  await dialog.getByRole('button', {name: 'Создать задачу', exact: true}).click();
  await expect(page).toHaveURL(new RegExp('/browse/' + second.key + '-[0-9]+'));
  await expect(page.getByRole('heading', {name: draft})).toBeVisible();
});

test('inactive members are visible in the roster and labelled in user selections', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const name = 'Бывший Соавтор';
  const {userId} = await body<{userId: string}>(await page.request.post('/api/invites', {
    headers, data: {name, email: uniqueEmail('orlov')},
  }), 201);
  const project = await body<Project>(await page.request.post('/api/projects', {
    headers, data: {key: projectKey('RST'), name: 'Реестр отгрузок'},
  }), 201);
  const path = '/projects/' + project.id;
  await body(await page.request.post('/api' + path + '/members', {headers, data: {userId, role: 'member'}}), 201);
  await body(await page.request.patch('/api/users/' + userId, {headers, data: {active: false}}), 200);
  await page.goto(path + '/members');
  await expect(page.getByRole('row').filter({hasText: name})).toContainText('Деактивирован');
  await expect(page.getByRole('combobox', {name: 'Пользователь'}).locator('option').filter({hasText: name}))
    .toHaveText(name + ' (деактивирован)');
  await capture(page, 'inactive-member');
  await page.getByRole('button', {name: 'Создать задачу', exact: true}).click();
  const dialog = page.getByRole('dialog', {name: 'Создать задачу'});
  await expect(dialog.getByRole('combobox', {name: 'Исполнитель'}).locator('option').filter({hasText: name}))
    .toHaveText(name + ' (деактивирован)');
  await capture(page, 'inactive-assignee');
});

test('narrow project headings wrap and tabs and issue table stay independently scrollable', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const name = 'РегламентИнвентаризацииРаспределительногоТерминалаСевероВостока';
  const project = await body<Project>(await page.request.post('/api/projects', {
    headers, data: {key: projectKey('RNG'), name},
  }), 201);
  const path = '/projects/' + project.id;
  const issue = await body<Issue>(await page.request.post('/api' + path + '/issues', {
    headers, data: {title: 'Сверить долги по возвратным контейнерам'},
  }), 201);
  await page.setViewportSize({width: 390, height: 844});
  await page.goto(path + '/issues');
  const heading = page.getByRole('heading', {name});
  await expect(heading).toBeInViewport();
  const box = await heading.boundingBox();
  expect(box && box.x >= 0 && box.x + box.width <= 390).toBe(true);
  const tabs = page.getByRole('navigation', {name: 'Навигация проекта'});
  await expect(tabs).toBeVisible();
  for (const link of await tabs.getByRole('link').all()) await expect(link).toBeInViewport({ratio: 0.95});
  const more = tabs.getByRole('button', {name: /^Ещё/});
  await more.press('Enter');
  await expect(tabs.getByRole('link', {name: 'Настройки', exact: true})).toBeInViewport({ratio: 0.95});
  await page.keyboard.press('Escape');
  await expect(more).toBeFocused();
  const table = page.getByRole('region', {name: /Таблица задач проекта/});
  await expect(table.getByText(issue.key)).toBeInViewport();
  const lastColumn = table.getByRole('columnheader').last();
  await table.focus();
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => table.evaluate(element => element.scrollLeft)).toBeGreaterThan(0);
  await table.evaluate(element => { element.scrollLeft = element.scrollWidth; });
  await expect(lastColumn).toBeInViewport();
  await expect(page.getByText('Прокрутите таблицу, чтобы увидеть остальные колонки')).toBeVisible();
  await table.evaluate(element => { element.scrollLeft = 0; });
  await capture(page, 'project-issues');
});

test('admin screens and missing issue and page show their own breadcrumb trails', async ({page, baseURL, administrator}) => {
  await signIn(page.request, administrator, baseURL!);
  const trail = page.getByRole('navigation', {name: 'Хлебные крошки'});
  for (const [route, current, frame] of [
    ['/admin/custom-fields', 'Дополнительные поля', 'admin-fields'],
    ['/admin/notification-schemes', 'Схемы уведомлений', 'admin-notifications'],
    ['/неизвестная-страница', 'Страница не найдена', 'missing-page'],
    ['/browse/NONE-142', 'NONE-142', 'missing-issue'],
  ] as const) {
    await page.goto(route);
    await expect(trail.locator('[aria-current="page"]')).toHaveText(current);
    await capture(page, frame);
    if (frame === 'admin-fields') {
      await page.getByRole('button', {name: 'Создать поле', exact: true}).click();
      const dialog = page.getByRole('dialog', {name: 'Создать поле'});
      const header = dialog.getByRole('heading', {name: 'Создать поле'});
      const content = dialog.getByLabel('Название поля');
      const [headerBox, inputBox] = await Promise.all([header.boundingBox(), content.boundingBox()]);
      expect(headerBox && inputBox && Math.abs(headerBox.x - inputBox.x)).toBeLessThan(3);
      await capture(page, 'create-field');
    }
  }
});
