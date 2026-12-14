import type { APIResponse } from '@playwright/test';
import type { Issue, Project } from '../packages/shared/src';
import { expect, projectKey, signIn, test, uniqueEmail } from './fixtures';
import { captureScreen } from './screen-audit';

async function payload<T>(response: APIResponse, status: number) {
  const body = await response.text();
  expect(response.status(), body).toBe(status);
  return (body ? JSON.parse(body) : undefined) as T;
}

test('j and k navigate issues; e, a, i, and m use the current card and respect editing focus', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const project = await payload<Project>(await page.request.post('/api/projects', {
    headers, data: {name: 'Инвентаризация терминала', key: projectKey('KBD')},
  }), 201);
  const path = '/projects/' + project.id;
  const first = await payload<Issue>(await page.request.post('/api' + path + '/issues', {
    headers, data: {title: 'Опломбировать контейнер № 42', assigneeId: null},
  }), 201);
  const latest = await payload<Issue>(await page.request.post('/api' + path + '/issues', {
    headers, data: {title: 'Сверить накладные ночного склада', assigneeId: null},
  }), 201);

  await page.goto(path + '/issues');
  await expect(page.getByRole('button', {name: latest.title})).toBeVisible();
  await page.keyboard.press('j');
  const panel = page.getByRole('dialog', {name: 'Задача ' + latest.key});
  await expect(panel.getByRole('heading', {name: latest.title})).toBeVisible();
  await page.keyboard.press('j');
  await expect(page.getByRole('dialog', {name: 'Задача ' + first.key}).getByRole('heading', {name: first.title})).toBeVisible();
  await page.keyboard.press('k');
  await expect(panel.getByRole('heading', {name: latest.title})).toBeVisible();
  await expect(panel.getByRole('button', {name: 'Редактировать задачу', exact: true})).toBeVisible();
  await page.keyboard.press('e');
  const editor = page.getByRole('dialog', {name: 'Редактировать задачу'});
  await expect(editor.getByRole('button', {name: 'Сохранить', exact: true})).toBeEnabled();
  await expect(editor.getByRole('textbox', {name: 'Заголовок', exact: true})).toBeFocused();
  await captureScreen(page, 'assignment', 'edit-issue-default');
  await page.keyboard.press('Escape');
  await expect(editor).toBeHidden();

  await page.keyboard.press('a');
  const assignment = page.getByRole('dialog', {name: 'Назначить исполнителя'});
  const assignee = assignment.getByRole('combobox', {name: 'Исполнитель'});
  await expect(assignee).toBeFocused();
  await captureScreen(page, 'assignment', 'assign-issue', undefined, async () => {
    await expect(assignee).toBeFocused();
  });
  await page.keyboard.press('Escape');
  await expect(assignment).toBeHidden();
  await page.keyboard.press('i');
  await expect.poll(async () => (await payload<Issue>(await page.request.get('/api/issues/' + latest.key), 200)).assignee?.name).toBe(administrator.name);
  await expect(panel.locator('.issue-detail-row').filter({hasText: 'Исполнитель'})).toContainText(administrator.name);
  await page.keyboard.press('a');
  await expect(assignee).toBeFocused();
  await assignee.selectOption('');
  await assignment.getByRole('button', {name: 'Сохранить', exact: true}).click();
  await expect(assignment).toBeHidden();
  await expect.poll(async () => (await payload<Issue>(await page.request.get('/api/issues/' + latest.key), 200)).assigneeId).toBeNull();
  await page.keyboard.press('l');
  const labels = panel.getByRole('textbox', {name: 'Метки', exact: true});
  await expect(labels).toBeFocused();
  await labels.press('Escape');
  await page.keyboard.press('s');
  const share = page.getByRole('dialog', {name: 'Поделиться'});
  await expect(share).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(share).toBeHidden();
  await expect(panel.getByRole('button', {name: 'История', exact: true})).toBeVisible();
  await panel.getByRole('button', {name: 'История', exact: true}).click();
  await page.keyboard.press('m');
  const comment = panel.getByRole('textbox', {name: 'Добавить комментарий', exact: true});
  await expect(comment).toBeFocused();
  await page.keyboard.insertText('Уточнили место выдачи. Клавиши ');
  await page.keyboard.type('g a i.');
  await expect(comment).toBeFocused();
  await panel.getByRole('button', {name: 'Отправить', exact: true}).click();
  await expect(panel.getByText('Уточнили место выдачи. Клавиши g a i.')).toBeVisible();
  await panel.focus();
  await panel.getByRole('button', {name: 'Всё', exact: true}).click();
  const entries = panel.locator('.issue-activity-list > li');
  await expect(entries.first()).toContainText('Уточнили место выдачи. Клавиши g a i.');
  await expect(entries.nth(1)).toBeVisible();
  await page.keyboard.press('n');
  await expect(entries.first()).toBeFocused();
  await page.keyboard.press('n');
  await expect(entries.nth(1)).toBeFocused();
  await page.keyboard.press('p');
  await expect(entries.first()).toBeFocused();
  await page.keyboard.press('Period');
  const operations = page.getByRole('dialog', {name: 'Операции с задачей'});
  const command = operations.getByRole('combobox');
  await command.fill('Добавить связь');
  await command.press('Enter');
  await expect(panel.getByRole('searchbox', {name: 'Связанная задача'})).toBeVisible();

  const search = new URLSearchParams({q: 'project = "' + project.key + '" ORDER BY key DESC'});
  await page.goto('/search?' + search);
  const latestResult = page.getByRole('link', {name: latest.title, exact: true});
  const firstResult = page.getByRole('link', {name: first.title, exact: true});
  await expect(latestResult).toBeVisible();
  await page.keyboard.press('f');
  await expect(page.locator('textarea').first()).toBeFocused();
  await page.locator('main').focus();
  await page.keyboard.press('j');
  await expect(latestResult).toBeFocused();
  await page.keyboard.press('j');
  await expect(firstResult).toBeFocused();
  await page.keyboard.press('k');
  await expect(latestResult).toBeFocused();
  await page.keyboard.press('o');
  await expect(page.getByRole('heading', {name: latest.title})).toBeVisible();
  await page.keyboard.press('j');
  await expect(page.getByRole('heading', {name: first.title})).toBeVisible();
  await page.keyboard.press('k');
  await expect(page.getByRole('heading', {name: latest.title})).toBeVisible();
  await page.keyboard.press('u');
  await expect(latestResult).toBeVisible();
});

test('read-only viewers can open issue operations and only see actions they can use', async ({page, browser, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const project = await payload<Project>(await page.request.post('/api/projects', {
    headers, data: {name: 'Открытые накладные', key: projectKey('KBD')},
  }), 201);
  const projectPath = '/api/projects/' + project.id;
  const issue = await payload<Issue>(await page.request.post(projectPath + '/issues', {
    headers, data: {title: 'Проверить холодную поставку'},
  }), 201);
  const viewer = {name: 'Пример Читателя Задачи', email: uniqueEmail('keyboard-viewer'), password: 'Длинный-Пароль-902'};
  const invite = await payload<{userId: string; url: string}>(await page.request.post('/api/invites', {
    headers, data: {name: viewer.name, email: viewer.email},
  }), 201);
  const guest = await browser.newContext({baseURL});
  try {
    await payload(await guest.request.post('/api/invites/accept', {
      headers, data: {token: new URL(invite.url).searchParams.get('token'), password: viewer.password},
    }), 204);
    await signIn(guest.request, viewer, baseURL!);
    await payload(await page.request.post(projectPath + '/members', {headers, data: {userId: invite.userId, role: 'viewer'}}), 201);
    const reader = await guest.newPage();
    await reader.goto('/browse/' + issue.key);
    await expect(reader.getByRole('button', {name: 'Действия с задачей'})).toBeVisible();
    await reader.keyboard.press('Period');
    const operations = reader.getByRole('dialog', {name: 'Операции с задачей'});
    await expect(operations).toContainText('Копировать ключ');
    await expect(operations.getByText(/назначить|редактировать/i)).toHaveCount(0);
    await reader.keyboard.press('Escape');
    await reader.keyboard.press('a');
    await expect(reader.getByRole('dialog')).toHaveCount(0);
  } finally {
    await guest.close();
  }
});
