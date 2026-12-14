import {randomUUID} from 'node:crypto';
import type {IssueOptions, WorkflowState} from '../packages/shared/src';
import {expect, projectKey, signIn, test, uniqueTag} from './fixtures';
import {captureScreen} from './screen-audit';

test.use({locale: 'ru-RU'});

for (const language of ['ru', 'en'] as const) test(
  'task creation and editing follow screen tabs and the card respects pinning and empty fields (' + language + ')',
  async ({page, baseURL, administrator}) => {
  test.setTimeout(180_000);
  const text = (ru: string, en: string) => language === 'ru' ? ru : en;
  const capture = (name: string, beforeCapture?: () => Promise<void>) =>
    captureScreen(page, 'issue', name, undefined, beforeCapture, language);
  const titleLabel = text('Заголовок', 'Summary');
  const descriptionLabel = text('Описание', 'Description');
  const labelsLabel = text('Метки', 'Labels');
  const dueDateLabel = text('Срок', 'Due date');
  const priorityLabel = text('Приоритет', 'Priority');
  const createLabel = text('Создать задачу', 'Create issue');
  const requestTab = text('Заявка', 'Request');
  const createDetailsTab = text('Детали поставки', 'Delivery details');
  const editPlanningTab = text('Планирование', 'Planning');
  const viewDeliveryTab = text('Доставка', 'Delivery');
  const viewInternalTab = text('Служебное', 'Internal');
  const labels = text('поставка, север', 'delivery, north');
  const commentText = text('Проверить документы перед погрузкой.', 'Check the paperwork before loading.');
  const pinnedTitle = text('Закреплённые поля', 'Pinned fields');
  const pin = (field: string) => page.getByRole('button', {
    name: text('Закрепить поле', 'Pin field') + ' · ' + field, exact: true,
  });
  const unpin = (field: string) => page.getByRole('button', {
    name: text('Открепить поле', 'Unpin field') + ' · ' + field, exact: true,
  });
  const headers = await signIn(page.request, administrator, baseURL!);
  expect((await page.request.patch('/api/profile', {
    headers, data: {name: text(administrator.name, 'Issue Tester'), language, theme: 'system'},
  })).status()).toBe(200);
  async function create(path: string, data: unknown) {
    const result = await page.request.post('/api' + path, {headers, data});
    expect(result.status(), await result.text()).toBe(201);
    return await result.json() as {id: string};
  }
  const project = await create('/projects', {key: projectKey('FORM'), name: text('Поставки северного терминала', 'North terminal deliveries')});
  const projectPath = '/projects/' + project.id;
  const settings = projectPath + '/screens';
  const {types, statuses} = await (await page.request.get('/api' + projectPath + '/issue-options')).json() as IssueOptions;
  const typeId = types.find(type => type.isDefault)!.id;
  const namespace = uniqueTag();
  const admin = '/admin/screens/';
  const editName = text('Согласование сроков ', 'Confirm delivery dates ') + namespace;
  const title = text('Согласовать сроки доставки на северный терминал', 'Confirm the north terminal delivery schedule');
  const description = text('Терминал готов принять палеты на следующей неделе.', 'The terminal can receive pallets next week.');
  const entry = await create(admin + 'screens', {
    name: text('Регистрация поставки ', 'Register a delivery ') + namespace, description: '',
    tabs: [
      {id: randomUUID(), name: requestTab, fields: ['title', 'labels']},
      {id: randomUUID(), name: createDetailsTab, fields: ['description']},
    ],
    required: ['title', 'description'],
  });
  const edit = await create(admin + 'screens', {
    name: editName, description: '',
    tabs: [
      {id: randomUUID(), name: text('Согласование', 'Approval'), fields: ['title', 'description']},
      {id: randomUUID(), name: editPlanningTab, fields: ['dueDate', 'labels']},
    ],
    required: [],
  });
  const view = await create(admin + 'screens', {
    name: text('Карточка терминала ', 'Terminal issue view ') + namespace, description: '',
    tabs: [
      {id: randomUUID(), name: viewDeliveryTab, fields: ['description', 'statusId', 'priorityId', 'dueDate', 'labels']},
      {id: randomUUID(), name: viewInternalTab, fields: ['authorId', 'createdAt']},
    ],
    required: [],
  });
  const operations = await create(admin + 'screen-schemes', {
    name: text('Операции терминала ', 'Terminal issue operations ') + namespace, description: '', defaultScreenId: view.id,
    createScreenId: entry.id, editScreenId: edit.id,
  });
  const scheme = await create(admin + 'type-screen-schemes', {
    name: text('Схема терминала ', 'Terminal issue scheme ') + namespace, description: '', defaultSchemeId: operations.id, mappings: [],
  });
  expect((await page.request.put('/api' + settings + '/scheme', {
    headers, data: {schemeId: scheme.id, version: 0},
  })).status()).toBe(200);
  expect((await page.request.put('/api' + settings + '/layout/' + typeId, {headers, data: {version: 0, fields: [
    {field: 'description', section: 'description'}, {field: 'priorityId', section: 'context'},
    {field: 'dueDate', section: 'empty'}, {field: 'labels', section: 'hidden'},
  ]}})).status()).toBe(200);

  const workflow = '/api' + projectPath + '/workflow';
  const targetStatus = statuses.find(status => status.category === 'in_progress')!;
  const initialStatus = statuses.find(status => status.isDefault)!;
  const state = await (await page.request.get(workflow)).json() as WorkflowState;
  state.live.workflows.find(flow => !flow.typeIds.length)!.transitions.find(edge => edge.to === targetStatus.id)!.screenId = edit.id;
  const draft = await page.request.put(workflow + '/draft', {headers, data: {version: state.version, scheme: state.live}});
  expect(draft.status(), await draft.text()).toBe(200);
  const saved = await draft.json() as WorkflowState;
  expect((await page.request.post(workflow + '/publish', {headers, data: {version: saved.version}})).status()).toBe(200);

  await page.goto(projectPath + '/issues');
  await page.getByRole('button', {name: createLabel, exact: true}).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(titleLabel, {exact: true}).fill(title);
  await dialog.getByLabel(labelsLabel, {exact: true}).fill(labels);
  await expect(dialog.getByLabel(dueDateLabel, {exact: true})).toHaveCount(0);
  await dialog.getByRole('button', {name: createLabel, exact: true}).click();
  await expect(dialog.getByRole('tab', {name: createDetailsTab})).toHaveAttribute('aria-selected', 'true');
  await expect(dialog.getByRole('textbox', {name: descriptionLabel, exact: true})).toBeFocused();
  await dialog.getByRole('textbox', {name: descriptionLabel, exact: true}).fill(description);
  await capture('create');
  await dialog.getByRole('tab', {name: createDetailsTab}).press('ArrowLeft');
  await expect(dialog.getByRole('tab', {name: requestTab})).toBeFocused();
  await expect(dialog.getByLabel(titleLabel, {exact: true})).toHaveValue(title);
  await dialog.getByRole('button', {name: createLabel, exact: true}).click();
  await expect(page.getByRole('heading', {name: title})).toBeVisible();
  await expect(page.getByRole('tab', {name: viewDeliveryTab})).toBeVisible();
  await expect(page.getByText(description, {exact: true})).toBeVisible();
  await expect(page.getByText(labelsLabel, {exact: true})).toHaveCount(0);
  await page.getByRole('button', {name: text('Добавьте комментарий…', 'Add a comment…'), exact: true}).click();
  const comment = page.getByRole('textbox', {name: text('Добавить комментарий', 'Add a comment'), exact: true});
  await comment.fill(commentText);
  await page.getByRole('tab', {name: viewInternalTab, exact: true}).click();
  await expect(page.getByText(text('Автор', 'Reporter'), {exact: true})).toBeVisible();
  await page.getByRole('tab', {name: viewDeliveryTab, exact: true}).click();
  await expect(comment).toHaveText(commentText);
  await comment.clear();
  const more = page.locator('summary').filter({hasText: text('Дополнительные поля', 'More fields')});
  await expect(more).toBeVisible();
  await more.click();
  await pin(dueDateLabel).click();
  await expect(page.getByRole('heading', {name: pinnedTitle})).toBeVisible();
  await pin(priorityLabel).click();
  const earlier = page.getByRole('button', {name: text('Поднять поле «Приоритет»', 'Move “Priority” up'), exact: true});
  await earlier.press('Enter');
  const pins = page.getByRole('button', {name: new RegExp('^' + text('Открепить поле', 'Unpin field') + ' · ')});
  await expect(pins.first()).toHaveAccessibleName(text('Открепить поле · Приоритет', 'Unpin field · Priority'));
  await expect(unpin(priorityLabel)).toBeFocused();
  await page.reload();
  await expect(pins.first()).toHaveAccessibleName(text('Открепить поле · Приоритет', 'Unpin field · Priority'));
  await expect(unpin(dueDateLabel)).toBeVisible();
  const pinned = page.getByRole('region', {name: pinnedTitle});
  await capture('view', async () => {
    const boxedRows = await pinned.evaluate(group => {
      const bounds = group.getBoundingClientRect();
      const style = getComputedStyle(group);
      const leftEdge = bounds.left + Number.parseFloat(style.borderLeftWidth);
      const rightEdge = bounds.right - Number.parseFloat(style.borderRightWidth);
      return [...group.querySelectorAll(':scope > .screen-field-row')].map(row => {
        const rowBounds = row.getBoundingClientRect();
        return Number.parseFloat(getComputedStyle(row).borderTopWidth) > 0 &&
          Math.abs(rowBounds.left - leftEdge) < 1 && Math.abs(rowBounds.right - rightEdge) < 1;
      });
    });
    expect(boxedRows).toEqual([true, true]);
  });
  await unpin(priorityLabel).click();
  await unpin(dueDateLabel).click();
  await expect(page.getByRole('heading', {name: pinnedTitle})).toHaveCount(0);

  await page.getByRole('button', {name: text('Редактировать задачу', 'Edit issue'), exact: true}).click();
  await dialog.getByRole('tab', {name: editPlanningTab}).click();
  await dialog.getByLabel(dueDateLabel, {exact: true}).fill(text('31.03.2027', '03/31/2027'));
  await expect(dialog.getByLabel(labelsLabel, {exact: true})).toHaveValue(labels);
  await capture('edit');
  await dialog.getByRole('button', {name: text('Сохранить', 'Save'), exact: true}).click();
  await expect(dialog).not.toBeVisible();
  await expect(page.locator('time[datetime="2027-03-31"]')).toBeVisible();
  await expect(more).toHaveCount(0);

  await page.getByRole('button', {name: initialStatus.name, exact: true}).click();
  await page.getByRole('button', {name: targetStatus.name, exact: true}).click();
  await expect(page.getByRole('dialog', {name: editName})).toBeVisible();
  await dialog.getByRole('tab', {name: editPlanningTab}).click();
  await capture('transition');
  await dialog.getByRole('button', {name: targetStatus.name, exact: true}).click();
  await expect(dialog).not.toBeVisible();
  await expect(page.getByRole('button', {name: targetStatus.name, exact: true})).toBeVisible();

  await page.getByRole('link', {name: text('Настроить раскладку', 'Configure layout'), exact: true}).click();
  await expect(page).toHaveURL(projectPath + '/settings/screens?typeId=' + typeId);
});
