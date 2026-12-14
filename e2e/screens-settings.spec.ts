import type { Page } from '@playwright/test';
import type { IssueOptions, Screen, ScreenLayout, ScreenScheme, TypeScreenScheme, WorkflowState } from '../packages/shared/src';
import { expect, projectKey, signIn, test, uniqueTag } from './fixtures';
import { captureScreen } from './screen-audit';

test.use({trace: 'off', locale: 'ru-RU'});
const admin = '/admin/screens/';
const folder = 'screen-settings';

function responseFor(page: Page, path: string, method: string) {
  return page.waitForResponse(response =>
    new URL(response.url()).pathname === '/api' + path && response.request().method() === method);
}

for (const language of ['ru', 'en'] as const) test(
  'administrators configure reusable screens, operation and type schemes, and per-type layouts (' + language + ')',
  async ({page, baseURL, administrator}) => {
  test.setTimeout(180_000);
  const text = (ru: string, en: string) => language === 'ru' ? ru : en;
  const nameLabel = text('Название', 'Name');
  const saveLabel = text('Сохранить', 'Save');
  const deleteLabel = text('Удалить', 'Delete');
  const addField = text('Добавить поле', 'Add field');
  const addScreen = text('Добавить экран', 'Add screen');
  const addScheme = text('Добавить схему экранов', 'Add screen scheme');
  const addTypeScheme = text('Добавить схему типов задач', 'Add issue type screen scheme');
  const typeSchemes = text('Схемы экранов типов задач', 'Issue type screen schemes');
  const issueType = text('Тип задачи', 'Issue type');
  const sectionEmpty = text('Скрывать пустые', 'Hide when empty');
  const dueDate = text('Срок', 'Due date');
  const labelsSectionName = text('Раздел поля «Метки»', 'Section for “Labels”');
  const headers = await signIn(page.request, administrator, baseURL!);
  expect((await page.request.patch('/api/profile', {
    headers, data: {name: text(administrator.name, 'Site Tester'), language, theme: 'system'},
  })).status()).toBe(200);
  const projectName = text('Приёмка товаров на северном терминале', 'Inventory receiving at the north terminal');
  const projectResponse = await page.request.post('/api/projects', {
    headers, data: {key: projectKey('LAY'), name: projectName},
  });
  expect(projectResponse.status(), await projectResponse.text()).toBe(201);
  const {id} = await projectResponse.json() as {id: string};
  const project = '/projects/' + id;
  const options = await page.request.get('/api' + project + '/issue-options');
  expect(options.status()).toBe(200);
  const {types} = await options.json() as IssueOptions;
  const bug = types.find(type => type.name === text('Баг', 'Bug'))!;
  const marker = uniqueTag();
  const obsoleteName = text('Устаревший код перевозки ', 'Obsolete carrier code ') + marker;
  const fieldResponse = await page.request.post('/api/custom-fields', {
    headers, data: {name: obsoleteName, kind: 'text'},
  });
  expect(fieldResponse.status(), await fieldResponse.text()).toBe(201);
  const {id: obsoleteField} = await fieldResponse.json() as {id: string};
  const screenName = text('Приёмка и планирование ', 'Receiving and scheduling ') + marker;
  const schemeName = text('Операции склада ', 'Warehouse operations ') + marker;
  const typeSchemeName = text('Типы заявок на поставку ', 'Delivery request types ') + marker;
  const check = async (name: string) => {
    const findings = await captureScreen(page, folder, name, undefined, undefined, language);
    for (const finding of Object.values(findings)) {
      // The shared sidebar displays long project names with an ellipsis and a full-name tooltip.
      if (finding.truncated.includes('span «' + projectName + '»'))
        await expect(page.locator('.project-link > span').filter({hasText: projectName})).toHaveAttribute('title', projectName);
      expect(finding.truncated.filter(item => item !== 'span «' + projectName + '»')).toEqual([]);
      expect(finding.nativeControls).toEqual([]);
    }
  };

  await page.goto('/projects');
  const navigation = page.getByRole('navigation', {name: text('Администрирование', 'Administration')});
  await navigation.getByRole('link', {name: text('Экраны', 'Screens'), exact: true}).click();
  const add = page.getByRole('button', {name: addScreen, exact: true});
  await add.focus();
  await add.press('Enter');
  const editor = page.getByRole('dialog', {name: addScreen, exact: true});
  const name = editor.getByLabel(nameLabel, {exact: true});
  await expect(name).toBeFocused();
  await name.fill(screenName);
  await editor.getByLabel(text('Описание', 'Description'), {exact: true}).fill(text('Зафиксируйте плановую дату поставки и специальные указания.', 'Record the expected delivery date and any handling instructions.'));
  await editor.getByLabel(addField, {exact: true}).selectOption('description');
  await editor.getByLabel(addField, {exact: true}).selectOption('labels');
  await editor.getByRole('button', {name: text('Поднять «Метки»', 'Move “Labels” up')}).press('Enter');
  await editor.getByRole('button', {name: text('Добавить вкладку', 'Add tab')}).click();
  const tabName = editor.getByLabel(text('Название вкладки', 'Tab name'), {exact: true}).last();
  await expect(tabName).toBeFocused();
  await tabName.fill(text('Планирование', 'Planning'));
  await editor.getByLabel(addField, {exact: true}).last().selectOption('dueDate');
  await editor.getByRole('checkbox', {name: text('Обязательное поле «Срок»', 'Require “Due date”')}).check();
  await name.focus();
  await check('screen-editor');
  await editor.getByLabel(addField, {exact: true}).last().selectOption(obsoleteField);
  expect((await page.request.delete('/api/custom-fields/' + obsoleteField + '?confirm=true', {headers})).status()).toBe(204);

  const createScreen = responseFor(page, admin + 'screens', 'POST');
  await editor.getByRole('button', {name: saveLabel, exact: true}).click();
  const screenResponse = await createScreen;
  expect(screenResponse.status(), await screenResponse.text()).toBe(201);
  const screen = await screenResponse.json() as Screen;
  expect(screen.tabs.map(tab => [tab.name, tab.fields])).toEqual([
    [text('Основное', 'General'), ['title', 'labels', 'description']], [text('Планирование', 'Planning'), ['dueDate']],
  ]);
  expect(screen.required).toEqual(['dueDate']);
  await expect(add).toBeFocused();
  await expect(page.getByRole('status').filter({hasText: text(
    'Экран сохранён. Удалённые или недоступные поля пропущены.',
    'Screen saved. Deleted or unavailable fields were skipped.',
  )})).toBeVisible();
  await expect(page.getByText(screenName, {exact: true})).toBeVisible();
  await check('screens');

  await page.getByRole('button', {name: text('Копировать ', 'Copy ') + screenName, exact: true}).click();
  const copy = page.getByRole('dialog', {name: text('Копирование — ', 'Copy — ') + screenName});
  const copyName = screenName + text(' Копия', ' Copy');
  await expect(copy.getByLabel(nameLabel, {exact: true})).toHaveValue(copyName);
  await check('copy-screen');
  const copyRequest = responseFor(page, admin + 'screens', 'POST');
  await copy.getByRole('button', {name: saveLabel, exact: true}).click();
  const copied = await copyRequest;
  expect(copied.status(), await copied.text()).toBe(201);
  const copyScreen = await copied.json() as Screen;
  expect(copyScreen.tabs).toEqual(screen.tabs);
  await page.getByRole('button', {name: text('Удалить ', 'Delete ') + copyName, exact: true}).click();
  const deletion = page.getByRole('dialog', {name: text('Удалить ', 'Delete ') + copyName, exact: true});
  await check('delete-screen');
  const deleted = responseFor(page, admin + 'screens/' + copyScreen.id, 'DELETE');
  await deletion.getByRole('button', {name: deleteLabel, exact: true}).click();
  expect((await deleted).status()).toBe(204);

  await navigation.getByRole('link', {name: text('Схемы экранов', 'Screen schemes'), exact: true}).click();
  await page.getByRole('button', {name: addScheme, exact: true}).click();
  const operationEditor = page.getByRole('dialog', {name: addScheme, exact: true});
  await operationEditor.getByLabel(nameLabel, {exact: true}).fill(schemeName);
  await operationEditor.getByLabel(text('Экран по умолчанию', 'Default screen'), {exact: true}).selectOption(screen.id);
  await operationEditor.getByLabel(text('Редактирование', 'Edit'), {exact: true}).selectOption(screen.id);
  await check('screen-scheme-editor');
  const createScheme = responseFor(page, admin + 'screen-schemes', 'POST');
  await operationEditor.getByRole('button', {name: saveLabel, exact: true}).click();
  const schemeResponse = await createScheme;
  expect(schemeResponse.status(), await schemeResponse.text()).toBe(201);
  const scheme = await schemeResponse.json() as ScreenScheme;
  expect(scheme).toMatchObject({defaultScreenId: screen.id, createScreenId: null, editScreenId: screen.id, viewScreenId: null});
  await expect(page.getByText(schemeName, {exact: true})).toBeVisible();
  await check('screen-schemes');

  await navigation.getByRole('link', {name: typeSchemes, exact: true}).click();
  await page.getByRole('button', {name: addTypeScheme, exact: true}).click();
  const typesEditor = page.getByRole('dialog', {name: addTypeScheme, exact: true});
  await typesEditor.getByLabel(nameLabel, {exact: true}).fill(typeSchemeName);
  await typesEditor.getByLabel(text('Схема экранов по умолчанию', 'Default screen scheme'), {exact: true}).selectOption(scheme.id);
  await typesEditor.getByLabel(issueType, {exact: true}).selectOption(bug.catalogueId!);
  await typesEditor.getByLabel(text('Схема экранов', 'Screen scheme'), {exact: true}).selectOption(scheme.id);
  await typesEditor.getByRole('button', {name: text('Добавить соответствие', 'Add mapping')}).click();
  await check('type-screen-scheme-editor');
  const createTypeScheme = responseFor(page, admin + 'type-screen-schemes', 'POST');
  await typesEditor.getByRole('button', {name: saveLabel, exact: true}).click();
  const typesResponse = await createTypeScheme;
  expect(typesResponse.status(), await typesResponse.text()).toBe(201);
  const typeScheme = await typesResponse.json() as TypeScreenScheme;
  expect(typeScheme.mappings).toEqual([{typeId: bug.catalogueId, schemeId: scheme.id}]);
  await expect(page.getByText(typeSchemeName, {exact: true})).toBeVisible();
  await check('type-screen-schemes');

  await page.goto(project + '/settings/screens?typeId=' + bug.id);
  await expect(page.getByRole('heading', {name: text('Экраны и раскладка', 'Screens and layout')})).toBeVisible();
  await expect(page.getByLabel(issueType, {exact: true})).toHaveValue(bug.id);
  const assignment = page.getByRole('heading', {name: text('Схема экранов проекта', 'Project screen assignment')}).locator('..');
  await assignment.getByLabel(typeSchemes, {exact: true}).selectOption(typeScheme.id);
  const assign = responseFor(page, project + '/screens/scheme', 'PUT');
  await assignment.getByRole('button', {name: saveLabel, exact: true}).click();
  expect((await assign).status()).toBe(200);
  await expect(page.getByText(text('Схема назначена', 'Scheme assigned'), {exact: true})).toBeVisible();
  await expect(page.getByText(text('Экран просмотра — ', 'View screen — ') + screenName, {exact: true})).toBeVisible();
  const empty = page.getByRole('region', {name: sectionEmpty, exact: true});
  const details = page.getByRole('region', {name: text('Подробности', 'Details'), exact: true});
  await details.getByRole('listitem').filter({hasText: dueDate}).locator('.screen-layout-field-name')
    .dragTo(empty.getByRole('heading', {name: sectionEmpty}));
  await expect(empty.getByText(dueDate, {exact: true})).toBeVisible();
  const labelsSection = page.getByLabel(labelsSectionName, {exact: true});
  await labelsSection.focus();
  await labelsSection.press('End');
  await expect(labelsSection).toHaveValue('hidden');
  await expect(labelsSection).toBeFocused();
  const saveLayout = responseFor(page, project + '/screens/layout/' + bug.id, 'PUT');
  await page.getByRole('button', {name: saveLabel, exact: true}).last().click();
  const savedLayout = await saveLayout;
  expect(savedLayout.status(), await savedLayout.text()).toBe(200);
  const layout = await savedLayout.json() as ScreenLayout;
  expect(layout.fields).toEqual(expect.arrayContaining([
    {field: 'description', section: 'description'}, {field: 'dueDate', section: 'empty'}, {field: 'labels', section: 'hidden'},
  ]));
  await expect(page.getByText(text('Раскладка сохранена', 'Layout saved'), {exact: true})).toBeVisible();
  await check('project-layout');
  await page.reload();
  await expect(page.getByLabel(labelsSectionName, {exact: true})).toHaveValue('hidden');

  const state = await (await page.request.get('/api' + project + '/workflow')).json() as WorkflowState;
  const transition = state.live.workflows[0]!.transitions.find(edge =>
    edge.to === state.live.statuses.find(status => status.category === 'in_progress')!.id)!;
  await page.goto(project + '/settings/workflow');
  await page.getByRole('button', {name: text('Создать черновик', 'Create draft'), exact: true}).click();
  await page.getByRole('button', {name: text('В работе', 'In Progress'), exact: true}).click();
  const transitionEditor = page.getByRole('dialog', {name: text('Настроить переход', 'Configure transition')});
  await transitionEditor.getByLabel(text('Экран перехода', 'Transition screen'), {exact: true}).selectOption(screen.id);
  await check('workflow-screen-editor');
  await transitionEditor.getByRole('button', {name: text('Применить', 'Apply'), exact: true}).click();
  const saveDraft = responseFor(page, project + '/workflow/draft', 'PUT');
  await page.getByRole('button', {name: text('Сохранить черновик', 'Save draft'), exact: true}).click();
  const draft = await saveDraft;
  expect(draft.status(), await draft.text()).toBe(200);
  const workflow = await draft.json() as WorkflowState;
  expect(workflow.draft?.workflows[0]?.transitions.find(edge => edge.to === transition.to)?.screenId).toBe(screen.id);

});
