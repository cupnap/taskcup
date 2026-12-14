import {saveEvidenceScreenshot} from './screenshots';
import type {APIResponse, Locator, Page} from '@playwright/test';
import type {Board, Issue, Project} from '../packages/shared/src';
import {expect, projectKey, signIn, test} from './fixtures';

test.use({locale: 'ru-RU'});

async function body<T>(result: APIResponse, status: number) {
  const text = await result.text();
  expect(result.status(), text).toBe(status);
  return JSON.parse(text) as T;
}

async function capture(page: Page, name: string, target: Locator) {
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: width === 390 ? 844 : 1000});
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({colorScheme: theme, reducedMotion: 'reduce'});
      await target.evaluate(node => node.scrollIntoView({block: 'center', inline: 'nearest'}));
      await expect(target).toBeInViewport();
      await expect.poll(() => page.evaluate(() => ({
        fits: document.documentElement.scrollWidth <= window.innerWidth + 1,
        scheme: getComputedStyle(document.documentElement).colorScheme,
      }))).toEqual({fits: true, scheme: theme});
      await saveEvidenceScreenshot(page, `${name}-ru-${width}-${theme}.png`, {animations: 'disabled'});
    }
  }
  await page.setViewportSize({width: 1440, height: 1000});
  await page.emulateMedia({colorScheme: 'light', reducedMotion: 'reduce'});
}

test('the board pages query swimlanes and saves the Kanban sub-filter from settings', async ({page, administrator, baseURL}) => {
  const {request} = page;
  const headers = await signIn(request, administrator, baseURL!);
  await body(await request.patch('/api/profile', {headers, data: {name: administrator.name, language: 'ru', theme: 'system'}}), 200);
  const project = await body<Project>(await request.post('/api/projects', {headers, data: {
    key: projectKey('WAY'), name: 'Доставка по филиалам',
  }}), 201);
  const base = '/api/projects/' + project.id;
  const board = await body<Board>(await request.post(base + '/boards', {
    headers, data: {name: 'Входящие поставки', kind: 'kanban'},
  }), 201);
  const createIssue = (title: string, labels: string[]) =>
    request.post(base + '/issues', {headers, data: {title, labels}}).then(result => body<Issue>(result, 201));
  const road = await createIssue('Проверить пломбы перед разгрузкой', ['road', 'urgent']);
  const train = await createIssue('Утвердить окно прибытия вагона', ['train']);
  const laneNames = ['Автомобильные поставки', 'Срочные грузы', 'Возвраты тары', 'Портовые грузы', 'Железнодорожные поставки'];
  const filters = ['road', 'urgent', 'returns', 'port', 'train'];
  await body(await request.patch('/api/boards/' + board.id, {headers, data: {
    name: board.name, version: board.version, columns: board.columns, swimlanes: 'query',
    presentation: {
      lanes: laneNames.map((name, index) => ({name, q: 'labels = ' + filters[index]})),
      colors: {mode: 'query', rules: [{q: 'labels = urgent', color: '#bb3311'}]},
    },
  }}), 200);
  await page.goto('/boards/' + board.id);
  const card = page.getByRole('article', {name: road.key});
  await expect(card).toHaveAttribute('data-color', 'true');
  const firstLane = page.getByRole('button', {name: /Автомобильные поставки/});
  await firstLane.focus();
  await firstLane.press('Enter');
  await expect(firstLane).toHaveAttribute('aria-expanded', 'false');
  await expect(card).toHaveCount(0);
  await firstLane.press('Enter');
  await expect(card).toBeVisible();
  await capture(page, 'query-lanes', firstLane);

  const load = page.getByRole('button', {name: 'Показать ещё дорожки'});
  await expect(page.getByText('Железнодорожные поставки')).toHaveCount(0);
  await load.click();
  await expect(page.getByRole('article', {name: train.key})).toBeVisible();
  await page.getByRole('button', {name: 'Настройки доски', exact: true}).click();
  const dialog = page.getByRole('dialog', {name: 'Настройки доски'});
  const laneSettings = dialog.locator('details').filter({has: page.locator('summary').getByText('Запросы для дорожек', {exact: true})});
  await expect(laneSettings.locator('textarea').first()).toHaveValue('labels = road');
  await capture(page, 'query-lanes-settings', laneSettings.locator('summary'));
  await laneSettings.locator('summary').click();
  const colors = dialog.locator('details').filter({has: page.locator('summary').getByText('Цвета карточек', {exact: true})});
  await colors.locator('summary').click();
  await expect(colors.locator('input[type=color]')).toHaveValue('#bb3311');
  await capture(page, 'card-colors-settings', colors.locator('input[type=color]'));
  await colors.locator('summary').click();

  const layout = dialog.locator('details').filter({has: page.locator('summary').getByText('Поля карточек', {exact: true})});
  await layout.locator('summary').click();
  await layout.getByRole('group', {name: 'На доске'}).getByLabel('Поле 1').selectOption('reporter');
  await layout.getByRole('group', {name: 'В бэклоге'}).getByLabel('Поле 1').selectOption('status');
  await capture(page, 'card-layout-settings', layout.getByRole('group', {name: 'На доске'}));
  await layout.locator('summary').click();

  const details = dialog.locator('details').filter({has: page.locator('summary').getByText('Панель задачи', {exact: true})});
  await details.locator('summary').click();
  await details.getByRole('checkbox', {name: 'Открывать задачи в панели доски'}).check();
  await details.getByRole('checkbox', {name: 'Активность'}).uncheck();
  await capture(page, 'detail-panel-settings', details.getByRole('group', {name: 'Вкладки панели'}));
  await details.locator('summary').click();

  const calendar = dialog.locator('details').filter({has: page.locator('summary').getByText('Рабочий календарь', {exact: true})});
  await calendar.locator('summary').click();
  await calendar.getByRole('checkbox', {name: 'Использовать календарь доски в спринтах и отчётах'}).check();
  await calendar.getByLabel('Часовой пояс').fill('Europe/Athens');
  await calendar.getByLabel('Нерабочая дата', {exact: true}).fill('25.12.2026');
  await calendar.getByRole('button', {name: 'Добавить дату'}).click();
  await capture(page, 'working-days-settings', calendar.getByRole('group', {name: 'Рабочие дни недели'}));
  await calendar.locator('summary').click();

  const estimates = dialog.locator('details').filter({has: page.locator('summary').getByText('Единица оценки', {exact: true})});
  await estimates.locator('summary').click();
  await estimates.getByLabel('Единица оценки', {exact: true}).selectOption('issueCount');
  await capture(page, 'estimate-settings', estimates.getByLabel('Единица оценки', {exact: true}));
  await estimates.locator('summary').click();

  const release = dialog.locator('details').filter({has: page.locator('summary').getByText('Подфильтр Kanban', {exact: true})});
  await release.locator('summary').click();
  await release.getByLabel('Задачи выпущенных версий').selectOption('hide');
  await release.locator('textarea').fill('labels != train');
  await capture(page, 'release-filter-settings', release.locator('textarea'));
  await dialog.getByRole('button', {name: 'Сохранить изменения', exact: true}).click();
  await expect(dialog).toHaveCount(0);
  await expect(card.getByText('Автор', {exact: true})).toBeVisible();
  const config = await body<Board>(await request.get('/api/boards/' + board.id), 200);
  expect(config.presentation?.calendar?.holidays).toEqual(['2026-12-25']);
  expect(config.presentation?.estimation).toEqual({mode: 'issueCount'});
  await expect(page.getByRole('article', {name: train.key})).toHaveCount(0);
});

test('a business board groups cards and creates a workflow status by keyboard', async ({page, administrator, baseURL}) => {
  const {request} = page;
  const headers = await signIn(request, administrator, baseURL!);
  await body(await request.patch('/api/profile', {headers, data: {name: administrator.name, language: 'ru', theme: 'system'}}), 200);
  const project = await body<Project>(await request.post('/api/projects', {headers, data: {
    key: projectKey('CHK'), name: 'Контроль поставщиков',
  }}), 201);
  const base = '/api/projects/' + project.id;
  const board = await body<Board>(await request.post(base + '/boards', {
    headers, data: {name: 'Согласование счетов', kind: 'business'},
  }), 201);
  const issue = await body<Issue>(await request.post(base + '/issues', {
    headers, data: {title: 'Сверить счёт с договором'},
  }), 201);
  await page.goto('/boards/' + board.id);
  await expect(page.getByRole('article', {name: issue.key})).toBeVisible();
  const group = page.getByLabel('Группировка');
  await group.selectOption('assignee');
  await expect(page.getByRole('button', {name: /Без исполнителя/})).toBeVisible();
  await expect(page.getByRole('button', {name: 'Добавить статус'})).toHaveCount(0);
  await capture(page, 'business-group', group);
  await group.selectOption('none');
  const add = page.getByRole('button', {name: 'Добавить статус'});
  await add.focus();
  await add.press('Enter');
  const dialog = page.getByRole('dialog', {name: 'Добавить статус'});
  const name = dialog.getByLabel('Название колонки');
  await expect(name).toBeFocused();
  await name.fill('На согласовании');
  await dialog.getByLabel('Категория статуса').selectOption('in_progress');
  await capture(page, 'business-status', dialog);
  await dialog.getByRole('button', {name: 'Добавить статус'}).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('heading', {name: 'На согласовании', exact: true})).toBeVisible();
});
