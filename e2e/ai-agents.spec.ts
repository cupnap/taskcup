import type {AgentProfile, AgentSession, Issue, Page, Project} from '../packages/shared/src';
import {expect, projectKey, signIn, test, uniqueEmail} from './fixtures';
import {captureScreen} from './screen-audit';

test.use({locale: 'ru-RU', trace: 'off'});

test('project Studio and personal agent sessions preserve the issue, review and user controls', async ({
  page, request, baseURL, administrator,
}) => {
  test.setTimeout(150_000);
  const headers = await signIn(page.request, administrator, baseURL!);
  const setLocale = async (language: 'ru' | 'en') => {
    const profile = await page.request.patch('/api/profile', {
      headers, data: {name: administrator.name, language, theme: 'system'},
    });
    expect(profile.status()).toBe(200);
  };
  await setLocale('ru');
  const projectResponse = await page.request.post('/api/projects', {
    headers, data: {key: projectKey('RR'), name: 'График доставки в порт Вены'},
  });
  expect(projectResponse.status()).toBe(201);
  const project = await projectResponse.json() as Project;
  const projectPath = '/projects/' + project.id;
  const agentName = 'Проверка ночного расписания';
  const studio = projectPath + '/settings/agents';

  await page.goto(studio);
  await expect(page.getByRole('heading', {name: 'Агенты проекта', exact: true})).toBeVisible();
  const create = page.getByRole('button', {name: 'Создать агента', exact: true});
  await create.focus();
  await page.keyboard.press('Enter');
  const agentEditor = page.getByRole('dialog', {name: 'Создать агента'});
  const name = agentEditor.getByLabel('Название агента');
  await expect(name).toBeFocused();
  await name.fill(agentName);
  await agentEditor.getByLabel('Описание').fill('Сверяет ночные рейсы с критериями приёмки.');
  const instructions = 'Сформулируй риски перехода на новое расписание. Уточни регион запуска.';
  await agentEditor.getByLabel('Инструкции', {exact: true}).fill(instructions);
  await expect(agentEditor.getByText('Инструкции видны всем, кто может пользоваться агентом.', {exact: false})).toBeVisible();
  await captureScreen(page, 'ai-agents', 'studio-editor');
  await agentEditor.getByRole('button', {name: 'Сохранить'}).click();
  await expect(page.getByRole('heading', {name: agentName, exact: true})).toBeVisible();
  await captureScreen(page, 'ai-agents', 'studio');
  await page.getByRole('button', {name: 'Изменить агента «' + agentName + '»'}).click();
  const edit = page.getByRole('dialog', {name: 'Изменить агента'});
  await expect(edit.getByLabel('Инструкции', {exact: true})).toHaveValue(/Уточни регион/);
  await edit.getByRole('button', {name: 'Отмена'}).click();
  await setLocale('en');
  await page.reload();
  await page.getByRole('button', {name: 'Edit agent “' + agentName + '”'}).click();
  const english = page.getByRole('dialog', {name: 'Edit agent'});
  await expect(english.getByText('Everyone who can use this agent can read its instructions.', {exact: false})).toBeVisible();
  await english.getByRole('button', {name: 'Cancel'}).click();
  await setLocale('ru');
  await page.reload();
  await page.getByRole('button', {name: 'Изменить агента «' + agentName + '»'}).click();
  await edit.getByLabel('Описание').fill('Сверяет ночные рейсы и часовые пояса.');
  await edit.getByRole('button', {name: 'Сохранить'}).click();
  await expect(page.getByText('Сверяет ночные рейсы и часовые пояса.')).toBeVisible();

  const profilesResponse = await page.request.get('/api' + projectPath + '/agents');
  const {items: [agent]} = await profilesResponse.json() as Page<AgentProfile>;
  const membership = await page.request.post('/api' + projectPath + '/members', {
    headers, data: {userId: agent!.accountId, role: 'viewer'},
  });
  expect(membership.status()).toBe(201);
  const tokenResponse = await page.request.post('/api/service-accounts/' + agent!.accountId + '/tokens', {
    headers, data: {name: 'Исполнитель проверки', scopes: ['write'], days: 1},
  });
  expect(tokenResponse.status()).toBe(201);
  const {secret} = await tokenResponse.json() as {secret: string};
  const executor = {authorization: 'Bearer ' + secret};

  const issueResponse = await page.request.post('/api' + projectPath + '/issues', {
    headers, data: {title: 'Проверить критерии выпуска ночных рейсов'},
  });
  expect(issueResponse.status()).toBe(201);
  const issue = await issueResponse.json() as Issue;
  const issuePage = '/browse/' + issue.key;
  await page.goto(issuePage);
  const assign = page.getByRole('button', {name: 'Поручить агенту', exact: true});
  await assign.focus();
  await page.keyboard.press('Enter');
  const assignment = page.getByRole('dialog', {name: 'Поручить агенту'});
  const agentSelect = assignment.getByLabel('Агент', {exact: true});
  await expect(agentSelect).toBeFocused();
  await agentSelect.selectOption({label: agentName});
  await assignment.getByLabel('Поручение').fill('Сверь критерии выпуска с планом ночных рейсов.');
  await captureScreen(page, 'ai-agents', 'assign');
  const sessionCreated = page.waitForResponse(result => result.request().method() === 'POST' && result.url().endsWith('/sessions'));
  await assignment.getByRole('button', {name: 'Запустить сессию'}).click();
  const created = await sessionCreated;
  expect(created.status()).toBe(201);
  const session = await created.json() as AgentSession;
  const sessionApi = '/api/ai/agent-sessions/' + session.id;

  const execute = async (data: Record<string, unknown>) => {
    const result = await request.patch(sessionApi, {headers: executor, data});
    expect(result.status(), await result.text()).toBe(200);
    return await result.json() as AgentSession;
  };
  const claimed = await execute({operation: 'claim', version: session.version});
  await execute({operation: 'ask', version: claimed.version, text: 'Какой регион запускаем первым?'});
  await expect(page.getByRole('heading', {name: 'Сессии агентов', exact: true})).toBeVisible();
  await expect(page.getByText('Какой регион запускаем первым?', {exact: true})).toBeVisible({timeout: 15_000});
  await expect(page.getByRole('link', {name: issue.key, exact: true})).toHaveAttribute('href', issuePage);
  await captureScreen(page, 'ai-agents', 'session');
  await page.getByLabel('Ответ агенту').fill('Первым запускаем Вену.');
  const replied = page.waitForResponse(result => result.request().method() === 'PATCH' && result.url().endsWith(session.id));
  await page.getByRole('button', {name: 'Отправить ответ'}).click();
  const resumed = await (await replied).json() as AgentSession;
  const working = await execute({operation: 'claim', version: resumed.version});
  await execute({operation: 'complete', version: working.version, text: 'Проверьте часовой пояс Вены перед выпуском.'});
  await expect(page.getByText('Проверьте часовой пояс Вены перед выпуском.', {exact: true})).toBeVisible({timeout: 15_000});
  await page.getByRole('link', {name: 'К списку сессий'}).click();
  await page.getByLabel('Статус сессии').selectOption('succeeded');
  await expect(page.getByRole('main').getByRole('link', {name: issue.title, exact: true})).toBeVisible();
  await captureScreen(page, 'ai-agents', 'sessions-list');
  await page.getByLabel('Статус сессии').selectOption('failed');
  await expect(page.getByText('Сессий с таким статусом нет.', {exact: true})).toBeVisible();
  const secondResponse = await page.request.post('/api' + projectPath + '/agents/' + agent!.id + '/sessions', {
    headers, data: {issueId: issue.id, prompt: 'Уточни порядок публикации расписания.'},
  });
  expect(secondResponse.status()).toBe(201);
  const second = await secondResponse.json() as AgentSession;
  await page.goto('/your-work/agent-sessions/' + second.id);
  const cancel = page.getByRole('button', {name: 'Отменить сессию', exact: true});
  await cancel.click();
  const confirmation = page.getByRole('dialog', {name: 'Отменить сессию'});
  await expect(confirmation.getByRole('button', {name: 'Отмена', exact: true})).toBeFocused();
  await captureScreen(page, 'ai-agents', 'cancel');
  await page.keyboard.press('Escape');
  await expect(cancel).toBeFocused();
  await cancel.click();
  await confirmation.getByRole('button', {name: 'Отменить сессию', exact: true}).click();
  await expect(page.getByText('Отменена', {exact: true})).toBeVisible();

  await setLocale('en');
  await page.getByRole('link', {name: 'К списку сессий'}).click();
  await page.reload();
  await expect(page.getByRole('heading', {name: 'Agent sessions', exact: true})).toBeVisible();
  await expect(page.getByLabel('Session status')).toBeVisible();
});

test('Studio saves named credentials without revealing values and shows public instructions to a project viewer', async ({
  page, request, browser, baseURL, administrator,
}) => {
  test.setTimeout(140_000);
  const headers = await signIn(page.request, administrator, baseURL!);
  const locale = async (language: 'ru' | 'en') => {
    const profile = await page.request.patch('/api/profile', {headers, data: {name: administrator.name, language, theme: 'system'}});
    expect(profile.status()).toBe(200);
  };
  await locale('ru');
  const projectResponse = await page.request.post('/api/projects', {
    headers, data: {key: projectKey('SG'), name: 'Склад в Бремене'},
  });
  expect(projectResponse.status()).toBe(201);
  const project = await projectResponse.json() as Project;
  const agentName = 'Кладовщик ночной смены';
  const instructions = 'Сверь накладную перед приёмкой. Контекст доступен через {{secret.warehouse_token}}.';
  const projectPath = '/projects/' + project.id;
  const studio = projectPath + '/settings/agents';
  const created = await page.request.post('/api' + projectPath + '/agents', {headers, data: {
    name: agentName, description: 'Отвечает по приёмке.', enabled: true, execution: 'builtIn', instructions,
  }});
  expect(created.status()).toBe(201);

  await page.goto(studio);
  await page.getByRole('button', {name: 'Изменить агента «' + agentName + '»'}).click();
  const edit = page.getByRole('dialog', {name: 'Изменить агента'});
  await edit.getByRole('button', {name: 'Добавить секрет'}).click();
  await edit.getByLabel('Имя секрета', {exact: true}).fill('warehouse_token');
  const value = edit.getByLabel('Значение секрета', {exact: true});
  await value.fill('ab');
  await edit.getByRole('button', {name: 'Сохранить'}).click();
  await expect(edit.getByRole('alert')).toHaveText('Введите значение длиной от 3 до 500 символов.');
  await expect(value).toBeFocused();
  await expect(value).toHaveAttribute('aria-invalid', 'true');
  await captureScreen(page, 'ai-agents', 'studio-secret-error', undefined,
    () => edit.getByRole('alert').evaluate(element => element.scrollIntoView({block: 'center'})));

  const testSecret = 'test-warehouse-token-79017';
  await value.fill(testSecret);
  await expect(value).toHaveAttribute('type', 'password');
  await edit.getByLabel('Получать данные по HTTP').check();
  await edit.getByLabel('URL источника').fill('https://warehouse.example.test/status');
  await edit.getByLabel('Секрет для авторизации').selectOption('warehouse_token');
  await edit.getByRole('button', {name: 'Добавить поле'}).click();
  await expect(edit.getByLabel('Имя поля', {exact: true})).toBeFocused();
  await edit.getByLabel('Имя поля', {exact: true}).fill('status');
  const fieldPath = edit.getByLabel('Путь JSONPath', {exact: true});
  await fieldPath.fill('status');
  await edit.getByRole('button', {name: 'Сохранить'}).click();
  await expect(edit.getByRole('alert')).toHaveText('Укажите путь вида $.status, $.items[0].title или $.items[*].title — не больше одного [*].');
  await expect(fieldPath).toBeFocused();
  await expect(fieldPath).toHaveAttribute('aria-invalid', 'true');
  await fieldPath.fill('$.deliveries[*].status');
  const save = page.waitForResponse(result => result.request().method() === 'PATCH' && result.url().includes('/agents/'));
  await edit.getByRole('button', {name: 'Сохранить'}).click();
  const result = await save;
  expect(result.status()).toBe(200);
  expect(await result.text()).not.toContain(testSecret);
  await expect(edit).toBeHidden();

  await page.getByRole('button', {name: 'Изменить агента «' + agentName + '»'}).click();
  await expect(edit.getByText('Задан', {exact: true})).toBeVisible();
  await expect(edit.getByLabel('Новое значение', {exact: true})).toHaveValue('');
  await expect(edit.getByLabel('Секрет для авторизации')).toHaveValue('warehouse_token');
  await expect(edit.getByLabel('Путь JSONPath', {exact: true})).toHaveValue('$.deliveries[*].status');
  await captureScreen(page, 'ai-agents', 'studio-named-secrets', undefined,
    () => edit.getByLabel('URL источника').evaluate(element => element.scrollIntoView({block: 'center'})));

  const replacement = edit.getByLabel('Новое значение', {exact: true});
  const newSource = 'https://dispatch.example.test/status';
  await edit.getByLabel('URL источника').fill(newSource);
  await edit.getByRole('button', {name: 'Сохранить'}).click();
  await expect(edit.getByRole('alert')).toHaveText('Введите значение секрета заново, чтобы изменить источник.');
  await expect(replacement).toBeFocused();
  await expect(replacement).toHaveAttribute('aria-invalid', 'true');
  const newSecret = 'test-dispatch-token-65711';
  await replacement.fill(newSecret);
  const rebind = page.waitForResponse(response => response.request().method() === 'PATCH' && response.url().includes('/agents/'));
  await edit.getByRole('button', {name: 'Сохранить'}).click();
  const rebound = await rebind;
  expect(rebound.status()).toBe(200);
  const saved = await rebound.text();
  expect(saved).toContain(newSource);
  expect(saved).not.toContain(newSecret);
  await expect(edit).toBeHidden();

  await locale('en');
  await page.reload();
  await page.getByRole('button', {name: 'Edit agent “' + agentName + '”'}).click();
  const english = page.getByRole('dialog', {name: 'Edit agent'});
  await expect(english.getByLabel('New value', {exact: true})).toHaveValue('');
  await expect(english.getByText('Configured', {exact: true})).toBeVisible();
  await captureScreen(page, 'ai-agents', 'studio-named-secrets', undefined,
    () => english.getByLabel('Source URL').evaluate(element => element.scrollIntoView({block: 'center'})), 'en');
  await english.getByRole('button', {name: 'Cancel'}).click();

  const viewer = {name: 'Наблюдатель склада', email: uniqueEmail('warehouse-viewer'), password: 'Длинный-Пароль-Склада-721'};
  const invitation = await page.request.post('/api/invites', {headers, data: {name: viewer.name, email: viewer.email}});
  expect(invitation.status()).toBe(201);
  const {url, userId} = await invitation.json() as {url: string; userId: string};
  const acceptance = await request.post('/api/invites/accept', {headers, data: {
    token: new URL(url).searchParams.get('token'), password: viewer.password,
  }});
  expect(acceptance.status()).toBe(204);
  const membership = await page.request.post('/api' + projectPath + '/members', {headers, data: {userId, role: 'viewer'}});
  expect(membership.status()).toBe(201);

  const context = await browser.newContext({baseURL, locale: 'ru-RU'});
  try {
    await signIn(context.request, viewer, baseURL!);
    const viewerPage = await context.newPage();
    await viewerPage.goto(studio);
    const record = viewerPage.getByRole('listitem').filter({has: viewerPage.getByRole('heading', {name: agentName, exact: true})});
    await record.getByText('Инструкции', {exact: true}).click();
    await expect(record.getByText(instructions, {exact: true})).toBeVisible();
    await expect(viewerPage.getByRole('button', {name: 'Создать агента'})).toHaveCount(0);
    await expect(record.getByRole('button', {name: 'Изменить агента «' + agentName + '»'})).toHaveCount(0);
    await expect(record.getByText(newSource)).toHaveCount(0);
    await captureScreen(viewerPage, 'ai-agents', 'studio-viewer');
  } finally {
    await context.close();
  }
});
