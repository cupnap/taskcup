import type {Issue, LinkResult, Project} from '../packages/shared/src';
import {expect, projectKey, signIn, test, uniqueEmail, uniqueTag} from './fixtures';
import {captureScreen} from './screen-audit';

test.use({trace: 'off', locale: 'ru-RU'});
const screens = 'directory';

test('directory supports account editing, deletion cancellation and localized policy controls', async ({page, baseURL, administrator}) => {
  test.setTimeout(180_000);
  const headers = await signIn(page.request, administrator, baseURL!);
  const person = {name: 'Пример Записи Каталога', email: uniqueEmail('directory')};
  const invite = await page.request.post('/api/invites', {headers, data: person});
  expect(invite.status(), await invite.text()).toBe(201);
  await page.goto('/admin/users');
  await page.getByRole('searchbox', {name: 'Поиск по имени или почте'}).fill(person.email);
  const row = page.getByRole('row').filter({hasText: person.email});
  await expect(row).toContainText(person.name);
  await captureScreen(page, screens, 'users');
  const menu = row.locator('summary');
  await menu.click();
  await page.getByRole('button', {name: 'Изменить имя и почту'}).click();
  const editor = page.getByRole('dialog', {name: 'Изменить имя и почту'});
  await expect(editor.getByLabel('Имя', {exact: true})).toBeFocused();
  await captureScreen(page, screens, 'managed-profile');
  await editor.getByLabel('Имя', {exact: true}).fill('Пример Записи Каталога-После-Правки');
  await editor.getByRole('button', {name: 'Сохранить изменения', exact: true}).click();
  await expect(row).toContainText('Пример Записи Каталога-После-Правки');

  await row.locator('summary').click();
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', {name: 'Запланировать удаление'}).click();
  await expect(row).toContainText('Ожидает удаления');
  await row.locator('summary').click();
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', {name: 'Отменить удаление'}).click();
  await expect(row).toContainText('Приглашён');

  await page.getByRole('button', {name: 'Пригласить пользователя', exact: true}).click();
  await expect(page.getByRole('dialog', {name: 'Пригласить пользователя'})).toBeVisible();
  await captureScreen(page, screens, 'new-invite');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', {name: 'Пригласить пользователя', exact: true})).toBeFocused();
  await page.getByRole('button', {name: 'Импорт CSV', exact: true}).click();
  await expect(page.getByRole('dialog', {name: 'Импорт CSV'})).toBeVisible();
  await captureScreen(page, screens, 'csv-import');
  await page.keyboard.press('Escape');
  await page.goto('/admin/users/policy');
  await expect(page.getByLabel('Кто может приглашать')).toBeVisible();
  await captureScreen(page, screens, 'directory-policy');
});

test('directory group can be renamed and lists access grants and delegated controls', async ({page, administrator, baseURL}) => {
  test.setTimeout(120_000);
  const headers = await signIn(page.request, administrator, baseURL!);
  const name = 'Операторы сервиса ' + uniqueTag();
  const response = await page.request.post('/api/permissions/directory/groups', {headers, data: {name}});
  expect(response.status(), await response.text()).toBe(201);
  await page.goto('/admin/permissions/directory');
  await page.getByRole('searchbox', {name: 'Поиск', exact: true}).fill(name);
  await page.getByRole('button', {name, exact: true}).click();
  await expect(page.getByLabel('Группа по умолчанию')).toBeVisible();
  await captureScreen(page, screens, 'groups');
  await page.getByLabel('Название', {exact: true}).last().fill(name + ' — вечер');
  await page.getByRole('button', {name: 'Сохранить изменения', exact: true}).first().click();
  await expect(page.getByRole('heading', {name: name + ' — вечер', exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'Глобальные права', exact: true}).click();
  await page.getByText('Просмотр пользователей', {exact: true}).click();
  await expect(page.getByText('Массовое изменение задач', {exact: true})).toHaveCount(0);
  await expect(page.getByText('Управление подписками групп на фильтры', {exact: true})).toHaveCount(0);
  await expect(page.getByLabel('Все пользователи')).toBeVisible();
  await captureScreen(page, screens, 'global-grants');
  await page.getByRole('button', {name: 'Доступ к Taskcup', exact: true}).click();
  await expect(page.getByLabel('Разрешать вход по членству в группе')).toBeVisible();
  await captureScreen(page, screens, 'product-access');
  const role = 'Дежурный диспетчер ' + uniqueTag();
  expect((await page.request.post('/api/permissions/directory/roles', {headers, data: {name: role}})).status()).toBe(201);
  await page.getByRole('button', {name: 'Роли проекта', exact: true}).click();
  await page.getByRole('button', {name: role, exact: true}).click();
  await expect(page.getByRole('heading', {name: role, exact: true})).toBeVisible();
  await captureScreen(page, screens, 'roles');
});

test('an outsider can ask for access from a hidden project and an author can request access for a mention', async ({
  page, browser, administrator, baseURL,
}) => {
  test.setTimeout(180_000);
  const headers = await signIn(page.request, administrator, baseURL!);
  const projectResponse = await page.request.post('/api/projects', {
    headers, data: {key: projectKey('DIR'), name: 'Работа с заявками сервисной группы'},
  });
  expect(projectResponse.status(), await projectResponse.text()).toBe(201);
  const project = await projectResponse.json() as Project;
  const issueResponse = await page.request.post(`/api/projects/${project.id}/issues`, {
    headers, data: {title: 'Сверить заявки на доступ к каталогу'},
  });
  expect(issueResponse.status(), await issueResponse.text()).toBe(201);
  const issue = await issueResponse.json() as Issue;
  const applicant = {name: 'Заявитель Примеров', email: uniqueEmail('access'), password: 'Распределять-Заявки-694'};
  const invitationResponse = await page.request.post('/api/invites', {
    headers, data: {name: applicant.name, email: applicant.email},
  });
  expect(invitationResponse.status(), await invitationResponse.text()).toBe(201);
  const invitation = await invitationResponse.json() as LinkResult;
  const context = await browser.newContext({baseURL});
  try {
    const outsider = await context.newPage();
    const accepted = await outsider.request.post('/api/invites/accept', {
      headers, data: {token: new URL(invitation.url).searchParams.get('token'), password: applicant.password},
    });
    expect(accepted.status(), await accepted.text()).toBe(204);
    await signIn(outsider.request, applicant, baseURL!);
    await outsider.goto('/browse/' + issue.key);
    await outsider.getByRole('link', {name: 'Запросить доступ'}).click();
    await expect(outsider.getByLabel('Ключ проекта или задачи')).toHaveValue(issue.key);
    await outsider.goto('/projects/' + project.id);
    await outsider.getByRole('link', {name: 'Запросить доступ'}).click();
    await expect(outsider.getByLabel('Ключ проекта или задачи')).toHaveValue(project.id);
    await captureScreen(outsider, screens, 'resource-request');
    await outsider.getByRole('button', {name: 'Отправить запрос'}).click();
    await expect(outsider.getByRole('status')).toContainText('Запрос принят');

    await outsider.route('**/api/invites/availability', route => route.fulfill({json: {available: true}}));
    await outsider.goto('/invite-user');
    await expect(outsider.getByLabel('Электронная почта')).toBeVisible();
    await captureScreen(outsider, screens, 'invite-user');

    await page.goto('/browse/' + issue.key);
    await page.getByRole('button', {name: 'Добавьте комментарий…'}).click();
    const comment = page.getByLabel('Добавить комментарий', {exact: true});
    await comment.pressSequentially('@Заявитель');
    await expect(page.getByRole('option', {name: /Заявитель Примеров/})).toContainText('Нет доступа к задаче');
    await captureScreen(page, screens, 'mention-candidates');
    await comment.press('Enter');
    await page.getByRole('button', {name: 'Запросить доступ для упомянутых'}).click();
    await expect(page.getByRole('status').filter({hasText: 'Запрос на доступ принят.'})).toBeVisible();
    await captureScreen(page, screens, 'mention-requested');

    await page.goto(`/projects/${project.id}/settings/access-requests`);
    const requests = page.getByRole('row').filter({hasText: applicant.name});
    await expect(requests).toHaveCount(2);
    await captureScreen(page, screens, 'project-requests');
    await requests.filter({hasText: /Проект/}).getByRole('button', {name: 'Одобрить'}).click();
    await expect(requests).toHaveCount(1);
    await page.getByLabel('Статус', {exact: true}).selectOption('approved');
    await expect(requests).toHaveCount(1);
  } finally {
    await context.close();
  }
  await page.goto('/profile');
  await page.getByLabel('Язык', {exact: true}).selectOption('en');
  await page.getByRole('button', {name: 'Сохранить изменения', exact: true}).first().click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await page.goto('/admin/users/policy');
  await expect(page.getByRole('heading', {name: 'Account settings'})).toBeVisible();
});

test('profile stores photo and privacy and site access requests follow the administrator toggle', async ({page, browser, administrator, baseURL}) => {
  test.setTimeout(180_000);
  const headers = await signIn(page.request, administrator, baseURL!);
  await page.goto('/profile');
  await page.getByLabel('Должность', {exact: true}).fill('Руководитель группы поддержки');
  await page.getByLabel('Видимость почты').selectOption('hidden');
  await page.getByLabel('Видимость профиля').selectOption('private');
  await page.getByTestId('profile-avatar-file').setInputFiles({
    name: 'аватар.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGO4Vx4ORAwQCgAw+gax/oLPqQAAAABJRU5ErkJggg==', 'base64'),
  });
  await expect(page.locator('.profile-avatar')).toBeVisible();
  await page.getByRole('button', {name: 'Сохранить изменения', exact: true}).first().click();
  await page.reload();
  await expect(page.getByLabel('Должность', {exact: true})).toHaveValue('Руководитель группы поддержки');
  await expect(page.getByLabel('Видимость почты')).toHaveValue('hidden');
  await expect(page.locator('.profile-avatar')).toBeVisible();
  await captureScreen(page, screens, 'profile');
  await page.goto('/admin/access-requests');
  await expect(page.getByRole('heading', {name: 'Запросы доступа'})).toBeVisible();
  await captureScreen(page, screens, 'access-requests');
  const context = await browser.newContext({baseURL});
  try {
    const guest = await context.newPage();
    await guest.goto('/request-access');
    await expect(guest.getByRole('heading', {name: 'Запросить доступ'})).toBeVisible();
    await expect(guest.getByText('Запросы на доступ к рабочему пространству закрыты.', {exact: false})).toBeVisible();
    await expect(guest.getByRole('button', {name: 'Отправить запрос'})).toHaveCount(0);
    await captureScreen(guest, 'review-site', 'request-access-closed');
    await page.goto('/admin/users/policy');
    const setting = page.getByLabel('Запросы доступа к рабочему пространству', {exact: true});
    await expect(setting).toHaveValue('off');
    await setting.selectOption('on');
    await page.getByRole('button', {name: 'Сохранить изменения', exact: true}).click();
    await expect(page.getByRole('status')).toContainText('Изменения сохранены');
    await captureScreen(page, 'review-site', 'directory-policy');
    await guest.goto('/login');
    await guest.getByRole('link', {name: 'Запросить доступ', exact: true}).click();
    const name = guest.getByLabel('Имя', {exact: true});
    await expect(name).toBeVisible();
    await captureScreen(guest, 'review-site', 'request-access');
    await name.focus();
    await guest.keyboard.type('Пример Гостя');
    const email = guest.getByLabel('Электронная почта', {exact: true});
    await guest.keyboard.press('Tab');
    await expect(email).toBeFocused();
    await email.fill(uniqueEmail('site-request'));
    await guest.keyboard.press('Tab');
    await expect(guest.getByRole('button', {name: 'Отправить запрос'})).toBeFocused();
    await guest.keyboard.press('Enter');
    await expect(guest.getByText('Запрос принят.', {exact: false})).toBeVisible({timeout:40_000});
  } finally {
    const restored = await page.request.patch('/api/users/policy',{headers,data:{allowSiteAccessRequests:null}});
    expect(restored.status(),await restored.text()).toBe(200);
    await context.close();
  }
});
