import {saveEvidenceScreenshot} from './screenshots';
import type {Page} from '@playwright/test';
import {expect, projectKey, signIn, test} from './fixtures';

async function capture(page: Page, name: string) {
  const viewport = page.viewportSize()!;
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: width === 1440 ? 960 : 844});
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({colorScheme, reducedMotion: 'reduce'});
      await page.evaluate(() => document.fonts.ready);
      await expect.poll(() => page.evaluate(() => ({
        fits: document.documentElement.scrollWidth <= window.innerWidth,
        theme: getComputedStyle(document.documentElement).colorScheme,
      }))).toEqual({fits: true, theme: colorScheme});
      await saveEvidenceScreenshot(page, `activity-${name}-ru-${width}-${colorScheme}.png`, {animations: 'disabled', fullPage: true});
    }
  }
  await page.setViewportSize(viewport);
  await page.emulateMedia({colorScheme: 'light'});
}

test('project summary and activity stay legible and can be filtered with the keyboard', async ({page, administrator, baseURL}) => {
  test.setTimeout(90_000);
  const headers = await signIn(page.request, administrator, baseURL!);
  const profile = await page.request.patch('/api/profile', {
    headers, data: {name: administrator.name, theme: 'system', language: 'ru'},
  });
  expect(profile.status(), await profile.text()).toBe(200);
  const key = projectKey('ACT');
  const created = await page.request.post('/api/projects', {
    headers, data: {key, name: 'Работа региональных терминалов', description: 'Планирование поставок и проверок на складах.'},
  });
  expect(created.status(), await created.text()).toBe(201);
  const {id} = await created.json() as {id: string};
  const project = '/projects/' + id;
  const title = 'Сверить документы поставки для пригородного терминала';
  const issue = await page.request.post('/api' + project + '/issues', {
    headers, data: {title, dueDate: new Date().toISOString().slice(0, 10)},
  });
  expect(issue.status(), await issue.text()).toBe(201);
  const {key: issueKey, statusId} = await issue.json() as {key: string; statusId: string};
  const issuePath = '/api/issues/' + issueKey;
  const comment = await page.request.post(issuePath + '/comments', {
    headers, data: {body: 'Получили накладную. Партия проверена, понадобится сверка с подрядчиком.'},
  });
  expect(comment.status(), await comment.text()).toBe(201);
  const {id: commentId} = await comment.json() as {id: string};
  const updated = await page.request.patch(issuePath, {headers, data: {title: title + ' (вечерняя смена)'}});
  expect(updated.status(), await updated.text()).toBe(200);

  await page.goto(project);
  await expect(page.getByRole('heading', {name: 'Сводка', exact: true})).toBeVisible();
  await expect(page.getByRole('heading', {name: 'Состояние задач', exact: true})).toBeVisible();
  await expect(page.getByRole('heading', {name: 'Последние действия', exact: true})).toBeVisible();
  await expect(page.getByText(/новый комментарий/)).toBeVisible();
  await capture(page, 'summary');
  const filter = page.getByText('Фильтры', {exact: true});
  await filter.focus();
  await filter.press('Enter');
  await page.getByLabel('Статус', {exact: true}).selectOption(statusId);
  await page.getByRole('button', {name: 'Применить', exact: true}).press('Enter');
  await expect(page.getByText('Фильтры (1)', {exact: true})).toBeFocused();
  await expect(page.getByRole('heading', {name: 'Состояние задач', exact: true})).toBeVisible();
  await expect(page.getByText(/новый комментарий/)).toBeVisible();
  await page.getByRole('link', {name: 'Открыть ленту', exact: true}).click();
  await expect(page.getByRole('heading', {name: 'Активность', exact: true})).toBeVisible();
  await expect(page.getByText(/новый комментарий/)).toBeVisible();
  await expect(page.getByText(/изменение задачи/)).toBeVisible();
  await capture(page, 'project');
  await page.getByRole('link', {name: /новый комментарий/}).click();
  await expect(page).toHaveURL(/\?person=[\da-f-]+$/);
  await expect(page.getByText(/изменение задачи/)).toBeVisible();
  await page.getByLabel('Тип действия').selectOption('commented');
  await expect(page.getByText(/новый комментарий/)).toBeVisible();
  await expect(page.getByText(/изменение задачи/)).toHaveCount(0);
  await expect(page.getByRole('link', {name: new RegExp(issueKey)}))
    .toHaveAttribute('href', '/browse/' + issueKey + '#comment-' + commentId);
});
