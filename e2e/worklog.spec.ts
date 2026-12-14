import type {APIResponse, Page} from '@playwright/test';
import {formatWorklogDuration, type Board, type Issue, type Project, type ReleaseVersion, type WorklogSettings} from '../packages/shared/src';
import {expect, projectKey, signIn, test} from './fixtures';
import {captureScreen} from './screen-audit';

test.use({locale: 'ru-RU', actionTimeout: 15000});

async function data<T>(pending: Promise<APIResponse>, status: number) {
  const response = await pending;
  const text = await response.text();
  expect(response.status(), text).toBe(status);
  return JSON.parse(text) as T;
}

async function capture(page: Page, screen: string, beforeCapture?: () => Promise<void>) {
  const report = await captureScreen(page, 'worklog', screen, undefined, beforeCapture);
  for (const findings of Object.values(report)) expect(findings.nativeControls).toEqual([]);
}

test('time tracking estimates and worklog actions work from the issue and weekly timesheet', async ({page, baseURL, administrator}) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const headers = await signIn(page.request, administrator, baseURL!);
  await expect(await page.request.patch('/api/profile', {headers, data: {
    name: administrator.name, language: 'ru', theme: 'system',
  }})).toBeOK();
  const project = await page.request.post('/api/projects', {
    headers, data: {key: projectKey('TIME'), name: 'Работы на приёмном терминале'},
  });
  expect(project.status(), await project.text()).toBe(201);
  const {id} = await project.json() as {id: string};
  const title = 'Сверить накладные перед отгрузкой';
  const issue = await page.request.post('/api/projects/' + id + '/issues', {headers, data: {title}});
  expect(issue.status(), await issue.text()).toBe(201);
  const {key} = await issue.json() as {key: string};
  await page.goto('/browse/' + key);
  const panel = page.getByRole('region', {name: 'Учёт времени', exact: true});
  await expect(panel).toBeVisible();
  await panel.getByRole('button', {name: 'Изменить оценки'}).press('Enter');
  const estimate = page.getByRole('dialog', {name: 'Изменить оценки'});
  const original = estimate.getByLabel('Первоначальная оценка');
  await expect(original).toBeFocused();
  await original.fill('1д 2ч');
  await capture(page, 'estimate');
  await estimate.getByRole('button', {name: 'Сохранить', exact: true}).click();
  await expect(estimate).toBeHidden();
  await expect(panel.getByRole('button', {name: 'Изменить оценки'})).toBeFocused();
  const settings = await data<WorklogSettings>(page.request.get('/api/worklog/settings'), 200);
  const durationText = (seconds: number) => formatWorklogDuration(seconds, settings, 'ru');
  await expect(panel.getByText(durationText(36000), {exact: true}).first()).toBeVisible();
  await page.getByRole('button', {name: 'Журнал работ', exact: true}).click();
  await expect(page.getByText('Записей о работе пока нет.')).toBeVisible();
  const activity = page.getByRole('region', {name: 'Активность'});
  await activity.getByRole('button', {name: 'Записать время'}).press('Enter');
  const add = page.getByRole('dialog', {name: 'Записать время'});
  const duration = add.getByLabel('Затраченное время');
  await expect(duration).toBeFocused();
  await duration.fill('1ч 30м');
  const note = 'Проверили номера пломб и приложили акт приёмки.';
  await add.getByLabel('Описание работы').fill(note);
  const visibility = add.getByLabel('Видимость записи');
  await expect(visibility).toBeEnabled();
  await visibility.selectOption('role:admin');
  const totalsHint = add.getByText('Закрытые записи учитываются в общем времени и при автоматическом пересчёте остатка.');
  await expect(totalsHint).toBeVisible();
  await expect(add.getByLabel('Пересчёт оставшегося времени')).toHaveAccessibleDescription(await totalsHint.innerText());
  await capture(page, 'add');
  await add.getByRole('button', {name: 'Записать время'}).click();
  await expect(add).toBeHidden();
  await expect(activity.getByText(note)).toBeVisible();
  await expect(panel.getByText(durationText(30600), {exact: true})).toBeVisible();
  await capture(page, 'issue');
  await page.getByRole('button', {name: 'Всё', exact: true}).click();
  await expect(activity.getByText(note)).toBeVisible();

  await page.goto('/worklog/timesheet');
  await expect(page.getByRole('heading', {name: 'Табель', exact: true})).toBeVisible();
  await expect(page.getByRole('main').getByRole('link', {name: new RegExp(key)})).toBeVisible();
  await capture(page, 'timesheet');

  await page.goto('/browse/' + key);
  await page.getByRole('button', {name: 'Журнал работ', exact: true}).click();
  await activity.getByRole('button', {name: 'Изменить запись'}).click();
  const edit = page.getByRole('dialog', {name: 'Изменить запись'});
  await edit.getByLabel('Затраченное время').fill('2ч');
  await expect(edit.getByLabel('Видимость записи')).toBeEnabled();
  await capture(page, 'edit');
  await edit.getByRole('button', {name: 'Сохранить', exact: true}).click();
  await expect(edit).toBeHidden();
  const remove = activity.getByRole('button', {name: 'Удалить запись'});
  await remove.click();
  const confirmation = page.getByRole('dialog', {name: 'Удалить запись'});
  await expect(confirmation).toBeVisible();
  await capture(page, 'delete');
  await page.keyboard.press('Escape');
  await expect(confirmation).toBeHidden();
  await expect(remove).toBeFocused();
  await remove.click();
  await confirmation.getByRole('button', {name: 'Удалить запись'}).click();
  await expect(activity.getByText('Записей о работе пока нет.')).toBeVisible();
  await expect(activity.getByRole('button', {name: 'Журнал работ'})).toBeFocused();

  expect(errors).toEqual([]);
});

test('admin time tracking settings are readable in Russian on desktop and mobile', async ({page, baseURL, administrator}) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const headers = await signIn(page.request, administrator, baseURL!);
  await expect(await page.request.patch('/api/profile', {headers, data: {
    name: administrator.name, language: 'ru', theme: 'system',
  }})).toBeOK();
  await page.goto('/projects');
  await page.getByRole('navigation', {name: 'Администрирование'}).getByRole('link', {name: 'Учёт времени', exact: true}).press('Enter');
  await expect(page.getByRole('heading', {name: 'Учёт времени', exact: true})).toBeVisible();
  await expect(page.getByLabel('Часов в рабочем дне')).toBeVisible();
  const report = await captureScreen(page, 'worklog', 'settings', undefined, async () => {
    await expect(page.getByRole('checkbox', {name: 'Включить учёт времени'})).toBeVisible();
    await expect(page.getByLabel('Рабочих дней в неделе')).toBeVisible();
    await expect(page.getByLabel('Формат отображения времени')).toBeVisible();
    await expect(page.getByLabel('Единица по умолчанию')).toBeVisible();
    await expect(page.getByRole('button', {name: 'Сохранить изменения', exact: true})).toBeEnabled();
  });
  for (const findings of Object.values(report)) {
    expect(findings.truncated).toEqual([]);
    expect(findings.nativeControls).toEqual([]);
  }
  expect(errors).toEqual([]);
});

test('workload reports, boards and TQL show time in the selected display format', async ({page, baseURL, administrator}) => {
  test.setTimeout(180_000);
  const headers = await signIn(page.request, administrator, baseURL!);
  const user = await data<{id: string}>(page.request.get('/api/profile'), 200);
  const project = await data<Project>(page.request.post('/api/projects', {
    headers, data: {key: projectKey('WRK'), name: 'Работы по разгрузке'},
  }), 201);
  const path = '/projects/' + project.id;
  const board = await data<Board>(page.request.post('/api' + path + '/boards', {
    headers, data: {name: 'Контроль разгрузки', kind: 'kanban'},
  }), 201);
  const version = await data<ReleaseVersion>(page.request.post('/api' + path + '/versions', {
    headers, data: {name: 'Первая поставка'},
  }), 201);
  const issue = await data<Issue>(page.request.post('/api' + path + '/issues', {
    headers, data: {title: 'Проверить разгрузку', assigneeId: user.id, extensions: {
      fixVersions: [version.id], originalEstimate: '5h',
    }},
  }), 201);
  await data(page.request.post('/api/issues/' + issue.key + '/worklogs', {
    headers, data: {seconds: 5400, startedAt: new Date().toISOString(), comment: 'Сверены номера контейнеров'},
  }), 201);
  const settings = await data<WorklogSettings>(page.request.get('/api/worklog/settings'), 200);
  const spent = formatWorklogDuration(5400, settings, 'ru');
  const remaining = formatWorklogDuration(12600, settings, 'ru');

  await page.goto(path + '/boards?board=' + board.id);
  const card = page.getByRole('article', {name: issue.key});
  await expect(card.getByText(spent, {exact: true})).toBeVisible();
  await expect(card.getByText(remaining, {exact: true})).toBeVisible();
  await capture(page, 'board');

  await page.goto(path + '/reports?board=' + board.id);
  await page.getByRole('navigation', {name: 'Категории отчётов'}).getByRole('link', {name: 'Учёт времени', exact: true}).click();
  const table = page.getByRole('table', {name: 'Отчёт по учёту времени'});
  await expect(table.getByText(spent, {exact: true})).toBeVisible();
  await expect(table.getByText(remaining, {exact: true})).toBeVisible();
  await capture(page, 'time-tracking-report');

  await page.getByRole('link', {name: 'Нагрузка пользователя'}).click();
  const users = page.getByRole('table', {name: 'Нагрузка пользователя'});
  await expect(users.getByRole('link', {name: project.name})).toBeVisible();
  await expect(users.getByText(remaining, {exact: true})).toBeVisible();
  await capture(page, 'user-workload-report');

  await page.getByRole('link', {name: 'Нагрузка по версии'}).click();
  const releases = page.getByRole('table', {name: 'Нагрузка по версии'});
  await page.getByRole('button', {name: 'Версия исправления'}).click();
  await page.getByRole('button', {name: new RegExp(version.name)}).click();
  await expect(releases.getByText(remaining, {exact: true})).toBeVisible();
  await expect(releases.getByRole('link', {name: new RegExp(issue.key)})).toBeVisible();
  await capture(page, 'version-workload-report');

  await page.goto('/search?' + new URLSearchParams({
    q: 'key = "' + issue.key + '" AND worklogComment ~ "номера контейнеров" ORDER BY timeSpent DESC',
    columns: 'key,title,timeSpent,worklogComment',
  }));
  const search = page.getByRole('region', {name: 'Найдено задач'});
  const row = search.getByRole('row').filter({has: page.getByRole('link', {name: issue.key})});
  await expect(row.getByText(spent, {exact: true})).toBeVisible();
  await expect(row.getByText('Сверены номера контейнеров', {exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'Колонки'}).click();
  await expect(page.getByRole('checkbox', {name: 'Дата записи о работе'})).toBeVisible();
  await capture(page, 'tql');
});
