import type {APIResponse, Page} from '@playwright/test';
import type {Issue, NotificationPreferences, Project, ProjectNotificationScheme, WorkflowState} from '../packages/shared/src';
import {expect, projectKey, signIn, test} from './fixtures';
import {captureScreen} from './screen-audit';

async function read<T>(response: Pick<APIResponse, 'text' | 'status'>, status: number) {
  const body = await response.text();
  expect(response.status(), body).toBe(status);
  return JSON.parse(body) as T;
}

async function capture(page: Page, screen: string, beforeCapture?: () => Promise<void>) {
  const findings = await captureScreen(page, 'notification-scheme-rules', screen, undefined, async () => {
    await page.evaluate(() => window.scrollTo(0, 0));
    await beforeCapture?.();
  });
  for (const result of Object.values(findings)) expect(result.nativeControls).toEqual([]);
}

test('правила проекта учитывают руководителей, автора действия и пользовательские поля', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const project = await read<Project>(await page.request.post('/api/projects', {headers,
    data: {key: projectKey('NOTICE'), name: 'Приёмка деталей вечерней сменой'},
  }), 201);
  const projectPath = '/projects/' + project.id;
  const field = await read<{id: string}>(await page.request.post('/api' + projectPath + '/custom-fields', {
    headers, data: {name: 'Согласующие приёмку', kind: 'users'},
  }), 201);
  const groups = await read<{id: string}>(await page.request.post('/api' + projectPath + '/custom-fields', {
    headers, data: {name: 'Группы эскалации', kind: 'groups'},
  }), 201);
  await page.goto(projectPath + '/settings/notifications');
  await expect(page.getByRole('row', {name: /Удаление комментариев/})).toBeVisible();
  const edit = page.getByRole('button', {name: 'Изменить получателей · Решение задач'});
  const row = page.getByRole('row', {name: /Решение задач/});
  await expect(row.getByText('По правилу «Смена статуса»', {exact:true})).toBeVisible();
  await edit.focus();
  await page.keyboard.press('Enter');
  const type = row.getByLabel('Тип получателя');
  await expect(type).toBeFocused();
  const add = row.getByRole('button', {name: 'Добавить получателя'});
  for (const choice of ['projectLead', 'componentLead', 'currentUser']) {
    await type.selectOption(choice);
    await add.click();
  }
  await type.selectOption('userField');
  await row.getByLabel('Поле пользователей', {exact: true}).selectOption(field.id);
  await add.click();
  await type.selectOption('groupField');
  await row.getByLabel('Поле групп', {exact: true}).selectOption(groups.id);
  await add.click();
  await capture(page, '01-project-recipient-editor');
  const savedRule = page.waitForResponse(response => response.url().endsWith('/api' + projectPath + '/notification-scheme') && response.request().method() === 'PATCH');
  await row.getByRole('button', {name: 'Сохранить изменения', exact: true}).click();
  const saved = await read<ProjectNotificationScheme>(await savedRule, 200);
  await expect(row.getByRole('listitem').getByText('Руководитель проекта', {exact: true})).toBeVisible();
  await expect(edit).toBeFocused();
  expect(saved.scheme.rules.resolved).toEqual([
    'watchers', 'assignee', 'author',
    'projectLead', 'componentLead', 'currentUser', 'userField:' + field.id, 'groupField:' + groups.id,
  ]);
  await capture(page, '02-project-scheme');
});

test('администратор создаёт событие, настраивает его получателей, архивирует и восстанавливает', async ({page, baseURL, administrator}) => {
  test.setTimeout(150_000);
  const headers = await signIn(page.request, administrator, baseURL!);
  const project = await read<Project>(await page.request.post('/api/projects', {headers,
    data: {key: projectKey('SCHM'), name: 'Координация оптовых заказов'},
  }), 201);
  const projectPath = '/projects/' + project.id;
  await page.goto('/admin/notification-schemes');
  await page.getByRole('button', {name: 'Создать событие', exact: true}).click();
  const form = page.getByRole('form', {name: 'Создать событие'});
  const name = 'Подтверждена накладная ' + project.key;
  await expect(form.getByLabel('Название события')).toBeFocused();
  await form.getByLabel('Название события').fill(name);
  await form.getByLabel('Описание').fill('Специалист сверил накладную с заказом.');
  await capture(page, '03-custom-event-editor');
  const created = page.waitForResponse(response => response.url().endsWith('/api/notifications/custom-events') && response.request().method() === 'POST');
  await form.getByRole('button', {name: 'Сохранить изменения', exact: true}).click();
  const event = await read<{id: string}>(await created, 201);
  const row = page.getByRole('listitem').filter({hasText: name});
  await expect(row).toBeVisible();
  await capture(page, '04-custom-event-catalog');

  await page.goto(projectPath + '/settings/notifications');
  await page.getByRole('button', {name: 'Изменить получателей · ' + name, exact: true}).click();
  const rule = page.getByRole('row').filter({hasText: name});
  await rule.getByLabel('Тип получателя').selectOption('projectLead');
  await rule.getByRole('button', {name: 'Добавить получателя'}).click();
  const savedRule = page.waitForResponse(response => response.url().endsWith('/api' + projectPath + '/notification-scheme') && response.request().method() === 'PATCH');
  await rule.getByRole('button', {name: 'Сохранить изменения', exact: true}).click();
  const saved = await read<ProjectNotificationScheme>(await savedRule, 200);
  await expect(rule.getByRole('listitem').getByText('Руководитель проекта', {exact: true})).toBeVisible();
  expect(saved.scheme.rules[`custom:${event.id}`]).toEqual(['projectLead']);

  const preferences = await read<NotificationPreferences>(await page.request.get('/api/notifications/preferences'), 200);
  expect((await page.request.put('/api/notifications/preferences', {
    headers, data: {...preferences, muteOwnActions: false},
  })).status()).toBe(200);
  const issue = await read<Issue>(await page.request.post('/api' + projectPath + '/issues', {headers,
    data: {title: 'Сверить документы на вечернюю доставку'},
  }), 201);
  await page.goto('/browse/' + issue.key);
  await expect(page.getByText(issue.title, {exact: true}).first()).toBeVisible();
  await expect(page.locator('summary').filter({hasText: 'Отправить событие'})).toHaveCount(0);

  const workflowPath = '/api' + projectPath + '/workflow';
  const workflow = await read<WorkflowState>(await page.request.get(workflowPath), 200);
  const transition = workflow.live.workflows.find(flow => flow.typeIds.length === 0)!.transitions
    .find(edge => (edge.from === null || edge.from === issue.statusId) && edge.to !== issue.statusId)!;
  await page.goto(projectPath + '/settings/workflow');
  await page.getByRole('button', {name: 'Создать черновик', exact: true}).click();
  await page.getByRole('button', {name: transition.name, exact: true}).click();
  const transitionDialog = page.getByRole('dialog', {name: 'Настроить переход'});
  const eventChoice = transitionDialog.getByLabel('Событие уведомлений');
  await eventChoice.selectOption(event.id);
  await capture(page, '06-transition-event', () => eventChoice.scrollIntoViewIfNeeded());
  await transitionDialog.getByRole('button', {name: 'Применить', exact: true}).click();
  const draftSaved = page.waitForResponse(response => response.url().endsWith(workflowPath + '/draft') && response.request().method() === 'PUT');
  await page.getByRole('button', {name: 'Сохранить черновик', exact: true}).click();
  const draft = await read<WorkflowState>(await draftSaved, 200);
  expect(draft.draft?.workflows.find(flow => flow.typeIds.length === 0)?.transitions
    .find(edge => edge.from === transition.from && edge.to === transition.to)?.notificationEventId).toBe(event.id);
  await read(await page.request.post(workflowPath + '/publish', {headers, data: {version: draft.version}}), 200);
  await read(await page.request.patch('/api/issues/' + issue.key, {headers, data: {statusId: transition.to}}), 200);
  await page.getByRole('button', {name: 'Уведомления', exact: true}).click();
  await expect(page.getByRole('region', {name: 'Уведомления', exact: true}).getByText(name, {exact: true})).toBeVisible();

  await page.goto('/admin/notification-schemes');
  await row.getByRole('button', {name: 'Архивировать', exact: true}).click();
  await expect(row.getByText('В архиве', {exact: true})).toBeVisible();
  await expect(page.getByRole('row').filter({hasText: name})).toHaveCount(0);
  await row.getByRole('button', {name: 'Восстановить', exact: true}).click();
  await expect(page.getByRole('row').filter({hasText: name})).toBeVisible();
});
