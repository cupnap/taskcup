import type { APIResponse, Page } from '@playwright/test';
import type { CustomFieldDefinition, Issue, IssueOptions, Project } from '../packages/shared/src';
import { expect, projectKey, signIn, test, uniqueEmail } from './fixtures';
import { captureScreen } from './screen-audit';

async function read<T>(response: Pick<APIResponse, 'text' | 'status'>, status: number) {
  const data = await response.text();
  expect(response.status(), data).toBe(status);
  return JSON.parse(data) as T;
}

async function capture(page: Page, name: string) {
  const findings = await captureScreen(page, 'customfield-schemes', name);
  for (const result of Object.values(findings)) expect(result.rawKeys).toEqual([]);
}

test('contextual field controls, configuration schemes and visibility in Russian', async ({page,baseURL,administrator}) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const headers = await signIn(page.request,administrator,baseURL!);
  const create = async <T,>(path: string, data: object) =>
    read<T>(await page.request.post('/api' + path,{headers,data}),201);
  const project = await create<Project>('/projects',{key:projectKey('FIELD'),name:'Приёмка и распределение поставок'});
  const projectPath = '/projects/' + project.id;
  const fieldsPath = projectPath + '/custom-fields';
  const types = (await read<IssueOptions>(await page.request.get('/api' + projectPath + '/issue-options'),200)).types;
  const bug = types.find(({name}) => name === 'Баг')!;
  const group = await create<{id: string}>('/permissions/directory/groups',{name:'Координаторы выгрузки ' + project.key});
  const note = await create<CustomFieldDefinition>('/custom-fields',{
    name:'Памятка службы логистики', kind:'readonly', projectIds:[project.id], defaultValue:'Сверьте накладную с заявкой.',
  });
  const secret = await create<CustomFieldDefinition>(fieldsPath,{name:'Условия отсрочки платежа',kind:'textarea'});
  await create<CustomFieldDefinition>(fieldsPath,{name:'Режим погрузки',kind:'radio',options:['Плановый','Срочный']});
  await create<CustomFieldDefinition>(fieldsPath,{name:'Проверка документов',kind:'checkboxes',options:['Накладная','Акт приёмки']});
  await create<CustomFieldDefinition>(fieldsPath,{name:'Группа согласования',kind:'group'});
  await create<CustomFieldDefinition>(fieldsPath,{name:'Проект получателя',kind:'project'});

  await page.goto('/admin/custom-fields');
  await expect(page.getByText(note.name,{exact:true})).toBeVisible();
  await capture(page,'01-admin-fields');

  await page.goto(projectPath + '/settings/custom-fields');
  await page.getByRole('button',{name:'Создать поле',exact:true}).click();
  const editor = page.getByRole('dialog',{name:'Создать поле'});
  await editor.getByLabel('Название поля').fill('Регион отгрузки');
  await editor.getByLabel('Тип значения').selectOption('cascade');
  await editor.getByLabel('Описание',{exact:true}).fill('Маршрут от терминала до получателя.');
  await editor.getByLabel('Подсказка к полю').fill('Укажите город из транспортной накладной.');
  await editor.getByRole('button',{name:'Добавить вариант',exact:true}).click();
  await editor.getByLabel('Вариант 1',{exact:true}).fill('Испания');
  await editor.getByRole('button',{name:'Добавить вложенный вариант для «Испания»'}).click();
  await editor.getByLabel('Вариант 2',{exact:true}).fill('Севилья');
  await editor.getByRole('button',{name:'Добавить вариант',exact:true}).click();
  await editor.getByLabel('Вариант 3',{exact:true}).fill('Румыния');
  await editor.getByRole('button',{name:'Переместить «Румыния» выше'}).click();
  const createFieldResponse = page.waitForResponse(response => response.url().endsWith('/api' + fieldsPath) && response.request().method() === 'POST');
  await capture(page,'02-cascade-editor');
  await editor.getByRole('button',{name:'Сохранить',exact:true}).click();
  const cascade = await read<CustomFieldDefinition>(await createFieldResponse,201);
  expect(cascade.options.filter((option) => !option.parentId).map(({name}) => name)).toEqual(['Румыния','Испания']);
  await expect(page.getByText('Регион отгрузки',{exact:true})).toBeVisible();
  await capture(page,'03-project-fields');

  await page.getByRole('button',{name:'Контексты поля «Регион отгрузки»'}).click();
  await page.getByRole('button',{name:'Добавить контекст',exact:true}).click();
  const contextEditor = page.getByRole('dialog',{name:'Добавить контекст'});
  await contextEditor.getByLabel('Название контекста').fill('Склад для разбирательств');
  await contextEditor.getByLabel('Все типы задач').uncheck();
  await contextEditor.getByRole('checkbox',{name:bug.name,exact:true}).check();
  await contextEditor.getByRole('button',{name:'Добавить вариант',exact:true}).click();
  await contextEditor.getByLabel('Вариант 1',{exact:true}).fill('Отдельный терминал');
  await contextEditor.getByLabel('Значение по умолчанию').selectOption({label:'Отдельный терминал'});
  await capture(page,'04-context-editor');
  await contextEditor.getByRole('button',{name:'Сохранить',exact:true}).click();
  const contexts = page.getByRole('dialog',{name:'Контексты поля «Регион отгрузки»'});
  await expect(contexts.getByText('Склад для разбирательств',{exact:true})).toBeVisible();
  await capture(page,'05-contexts');
  await page.keyboard.press('Escape');
  await expect(contexts).toHaveCount(0);

  const issueName = 'Сверить место выгрузки расходных материалов';
  await page.getByRole('button',{name:'Создать задачу',exact:true}).click();
  const issueEditor = page.getByRole('dialog',{name:'Создать задачу'});
  await issueEditor.getByLabel('Проект',{exact:true}).selectOption(project.id);
  await issueEditor.getByLabel('Заголовок',{exact:true}).fill(issueName);
  await issueEditor.getByLabel('Тип',{exact:true}).selectOption(bug.id);
  const region = issueEditor.getByLabel('Регион отгрузки',{exact:true});
  await expect(region.locator('option:checked')).toHaveText('Отдельный терминал');
  await issueEditor.getByLabel('Тип',{exact:true}).selectOption(types.find(({isDefault}) => isDefault)!.id);
  await region.selectOption({label:'Испания'});
  const child = issueEditor.getByLabel('Вложенный вариант',{exact:true});
  await child.selectOption({label:'Севилья'});
  await issueEditor.getByRole('radio',{name:'Срочный'}).check();
  await issueEditor.getByRole('checkbox',{name:'Акт приёмки'}).check();
  await issueEditor.getByLabel('Группа согласования',{exact:true}).selectOption(group.id);
  await issueEditor.getByLabel('Проект получателя',{exact:true}).selectOption(project.id);
  await issueEditor.getByLabel('Условия отсрочки платежа',{exact:true}).fill('Отсрочка утверждена отделом закупок.');
  await expect(issueEditor.getByText('Укажите город из транспортной накладной.')).toBeAttached();
  await expect(issueEditor.getByText(note.name,{exact:true})).toHaveCount(0);
  await region.scrollIntoViewIfNeeded();
  await capture(page,'06-issue-editor');
  const issueResponse = page.waitForResponse(response => response.url().endsWith('/api' + projectPath + '/issues') && response.request().method() === 'POST');
  await issueEditor.getByRole('button',{name:'Создать задачу',exact:true}).click();
  const issue = await read<Issue>(await issueResponse,201);
  await expect(page.getByRole('heading',{name:issueName,exact:true})).toBeVisible();
  await expect(page.getByText('Испания › Севилья',{exact:true})).toBeVisible();
  await expect(page.locator('.cf-detail').getByText('Сверьте накладную с заявкой.',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Изменить поле «' + note.name + '»'})).toHaveCount(0);
  await capture(page,'07-issue-card');

  const configurationName = 'Поля дежурной смены ' + project.key;
  await page.goto('/admin/custom-field-configurations');
  await page.getByRole('button',{name:'Создать конфигурацию'}).click();
  const configEditor = page.getByRole('dialog',{name:'Создать конфигурацию'});
  await configEditor.getByLabel('Название',{exact:true}).fill(configurationName);
  await configEditor.getByLabel('Поле',{exact:true}).selectOption(secret.id);
  await configEditor.getByRole('button',{name:'Добавить правило'}).click();
  await configEditor.getByRole('checkbox',{name:'Скрыто',exact:true}).check();
  await capture(page,'08-configuration-editor');
  const configurationResponse = page.waitForResponse(response => response.url().endsWith('/api/custom-fields/configurations') && response.request().method() === 'POST');
  await configEditor.getByRole('button',{name:'Сохранить',exact:true}).click();
  const configuration = await read<{id: string}>(await configurationResponse,201);
  await expect(page.getByText(configurationName,{exact:true})).toBeVisible();
  await capture(page,'09-configurations');

  const schemeName = 'Схема приёмки ' + project.key;
  await page.goto('/admin/custom-field-schemes');
  await page.getByRole('button',{name:'Создать схему'}).click();
  const schemeEditor = page.getByRole('dialog',{name:'Создать схему'});
  await schemeEditor.getByLabel('Название',{exact:true}).fill(schemeName);
  await schemeEditor.getByLabel('Конфигурация по умолчанию').selectOption(configuration.id);
  await schemeEditor.getByLabel('Тип',{exact:true}).selectOption({label:bug.name});
  await schemeEditor.getByRole('button',{name:'Добавить тип задачи'}).click();
  await capture(page,'10-scheme-editor');
  const schemeResponse = page.waitForResponse(response => response.url().endsWith('/api/custom-fields/schemes') && response.request().method() === 'POST');
  await schemeEditor.getByRole('button',{name:'Сохранить',exact:true}).click();
  const scheme = await read<{id: string}>(await schemeResponse,201);
  await expect(page.getByText(schemeName,{exact:true})).toBeVisible();
  await capture(page,'11-schemes');

  await page.goto(projectPath + '/settings/field-scheme');
  const assignment = page.getByLabel('Схема полей',{exact:true});
  await assignment.selectOption(scheme.id);
  await page.getByRole('button',{name:'Сохранить',exact:true}).click();
  await expect(page.getByRole('status').filter({hasText:'Изменения сохранены'})).toBeVisible();
  await capture(page,'12-assignment');

  await page.goto(projectPath + '/settings/custom-fields');
  await page.getByRole('button',{name:'Видимость поля «' + secret.name + '»'}).click();
  const explanation = page.getByRole('dialog',{name:'Видимость поля «' + secret.name + '»'});
  await expect(explanation.getByRole('status')).toContainText('Поле скрыто конфигурацией полей');
  await capture(page,'13-visibility');
  await page.keyboard.press('Escape');

  await page.goto('/browse/' + issue.key);
  await expect(page.getByText('Испания › Севилья',{exact:true})).toBeVisible();
  await expect(page.getByText(secret.name,{exact:true})).toHaveCount(0);
  const stored = await read<Issue>(await page.request.get('/api/issues/' + issue.key),200);
  expect(stored.extensions?.customFields).not.toHaveProperty(secret.id);
  expect(errors).toEqual([]);
});

test('a project lead sees the assigned field scheme while system administrators can change it', async ({page,browser,baseURL,administrator}) => {
  const headers = await signIn(page.request,administrator,baseURL!);
  const lead = {name:'Пример Руководителя', email:uniqueEmail('field-scheme-lead'), password:'Длинный-пароль-логиста-637'};
  const invite = await read<{url: string; userId: string}>(await page.request.post('/api/invites', {
    headers, data:{name:lead.name,email:lead.email},
  }),201);
  const leadContext = await browser.newContext({baseURL, locale:'ru-RU'});
  try {
    const token = new URL(invite.url).searchParams.get('token');
    const accepted = await leadContext.request.post('/api/invites/accept',{headers,data:{token,password:lead.password}});
    expect(accepted.status(),await accepted.text()).toBe(204);
    await signIn(leadContext.request,lead,baseURL!);
    const project = await read<Project>(await page.request.post('/api/projects',{
      headers, data:{key:projectKey('FS'),name:'Склад распределения грузов',leadId:invite.userId},
    }),201);
    const configuration = await read<{id: string}>(await page.request.post('/api/custom-fields/configurations',{
      headers, data:{name:'Условия приёмки ' + project.key},
    }),201);
    const schemeName = 'Схема оформления накладных ' + project.key;
    const scheme = await read<{id: string}>(await page.request.post('/api/custom-fields/schemes',{
      headers, data:{name:schemeName,defaultConfigurationId:configuration.id},
    }),201);
    const assignment = '/api/projects/' + project.id + '/custom-fields/scheme';
    expect(await read(await page.request.put(assignment,{headers,data:{schemeId:scheme.id}}),200))
      .toMatchObject({schemeId:scheme.id,schemeName});

    const leadPage = await leadContext.newPage();
    await leadPage.goto('/projects/' + project.id + '/settings/field-scheme');
    await expect(leadPage.getByRole('heading',{name:'Схема полей',exact:true})).toBeVisible();
    await expect(leadPage.getByText(schemeName,{exact:true})).toBeVisible();
    await expect(leadPage.getByLabel('Схема полей',{exact:true})).toHaveCount(0);
    await expect(leadPage.getByRole('button',{name:'Сохранить',exact:true})).toHaveCount(0);
    const rejected = await leadContext.request.put(assignment,{headers,data:{schemeId:null}});
    expect(rejected.status(),await rejected.text()).toBe(403);
    await capture(leadPage,'14-assignment-read-only');
  } finally {
    await leadContext.close();
  }
});
