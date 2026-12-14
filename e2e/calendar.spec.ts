import {saveEvidenceScreenshot} from './screenshots';
import type {APIResponse, Page} from '@playwright/test';
import type {Issue, Project} from '../packages/shared/src';
import {expect, projectKey, signIn, test} from './fixtures';

async function payload<T>(response: APIResponse, status: number): Promise<T> {
  const body = await response.text();
  expect(response.status(), body).toBe(status);
  return JSON.parse(body) as T;
}

async function capture(page: Page, name: string) {
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: width === 390 ? 844 : 1000});
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({colorScheme: scheme, reducedMotion: 'reduce'});
      expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe(scheme);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await saveEvidenceScreenshot(page, `calendar-${name}-ru-${width}-${scheme}.png`, {animations: 'disabled', fullPage: true});
    }
  }
  await page.setViewportSize({width: 1440, height: 1000});
  await page.emulateMedia({colorScheme: 'light', reducedMotion: 'reduce'});
}

test('calendar moves scheduled work, edits dates with the keyboard and creates on a selected day', async ({
  page, administrator, baseURL,
}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  await payload(await page.request.patch('/api/profile', {
    headers, data: {name: administrator.name, language: 'ru', theme: 'system', timeZone: 'UTC'},
  }), 200);
  const project = await payload<Project>(await page.request.post('/api/projects', {
    headers, data: {key: projectKey('CLN'), name: 'План приёмки склада'},
  }), 201);
  const month = new Date().toISOString().slice(0, 7);
  const day = (number: string) => month + '-' + number;
  const create = async (title: string, startDate: string | null, dueDate: string | null) =>
    payload<Issue>(await page.request.post('/api/projects/' + project.id + '/issues', {
      headers, data: {title, dueDate, extensions: {startDate}},
    }), 201);
  const unload = await create('Проверить разгрузку холодильного оборудования', day('06'), day('08'));
  const unscheduled = await create('Сверить подписи на транспортных накладных', null, null);
  const dragFromList = await create('Обновить журнал выданных пропусков', null, null);
  await create('Проверить соответствие температуры приёмки', day('07'), day('10'));

  await page.setViewportSize({width: 1440, height: 1000});
  await page.goto('/projects/' + project.id);
  const tab = page.getByRole('link', {name: 'Календарь', exact: true});
  await expect(tab).toBeVisible();
  await tab.click();
  const view = page.getByRole('region', {name: 'Календарь', exact: true});
  const date = (number: string) => view.locator('[data-calendar-date="' + day(number) + '"]');
  await date('06').getByRole('button').click();
  await view.getByRole('button', {name: 'Без срока', exact: true}).click();
  await expect(view.getByRole('link', {name: unscheduled.key + ' ' + unscheduled.title})).toBeVisible();
  await capture(page, 'month-unscheduled');

  const source = view.locator('.schedule-bar[data-calendar-key="' + unload.key + '"]').first();
  await source.dragTo(date('12'), {targetPosition: {x: 10, y: 10}});
  await expect.poll(async () => {
    const issue = await payload<Issue>(await page.request.get('/api/issues/' + unload.key), 200);
    return [issue.extensions?.startDate, issue.dueDate];
  }).toEqual([day('10'), day('12')]);
  const startHandle = view.locator('.schedule-handle[title="Перенести начало задачи ' + unload.key + '"]');
  await startHandle.dragTo(date('09'), {targetPosition: {x: 10, y: 10}});
  await expect.poll(async () => {
    const issue = await payload<Issue>(await page.request.get('/api/issues/' + unload.key), 200);
    return [issue.extensions?.startDate, issue.dueDate];
  }).toEqual([day('09'), day('12')]);

  const unscheduledLink = view.getByRole('link', {name: dragFromList.key + ' ' + dragFromList.title});
  await unscheduledLink.dragTo(date('16'), {targetPosition: {x: 10, y: 10}});
  await expect(view.locator('.schedule-bar[data-calendar-key="' + dragFromList.key + '"]')).toHaveCount(1);

  const edit = view.getByRole('button', {name: 'Изменить даты задачи ' + unscheduled.key});
  await edit.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', {name: 'Даты задачи ' + unscheduled.key});
  await expect(dialog.getByRole('textbox', {name: 'Дата начала'})).toBeFocused();
  const localizedDue = new Intl.DateTimeFormat('ru-RU', {
    day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'UTC',
  }).format(new Date(day('12')));
  await dialog.getByRole('textbox', {name: 'Срок', exact: true}).fill(localizedDue);
  await capture(page, 'date-editor');
  await dialog.getByRole('button', {name: 'Сохранить изменения', exact: true}).click();
  await expect(dialog).toBeHidden();
  await expect(view.locator('.schedule-bar[data-calendar-key="' + unscheduled.key + '"]')).toHaveCount(1);

  await date('12').getByRole('button').click();
  await view.getByRole('button', {name: 'Создать на эту дату'}).click();
  const title = 'Подтвердить доступ к зоне хранения';
  await view.getByRole('textbox', {name: 'Заголовок'}).fill(title);
  await view.getByRole('button', {name: 'Создать', exact: true}).click();
  await expect(view.getByRole('link', {name: new RegExp(title)}).last()).toBeVisible();

  await view.getByRole('button', {name: 'Следующий месяц'}).click();
  await expect(date('12')).toHaveCount(0);
  await view.getByRole('button', {name: 'Предыдущий месяц'}).click();
  await expect(date('12')).toHaveCount(1);
});
