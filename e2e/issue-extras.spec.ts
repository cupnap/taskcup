import type { APIResponse } from '@playwright/test';
import type { Board, Issue, IssueOptions, Project } from '../packages/shared/src';
import { expect, projectKey, signIn, test, uniqueEmail } from './fixtures';
import { captureScreen } from './screen-audit';

test.use({locale: 'ru-RU'});

async function payload<T>(response: APIResponse, status: number) {
  const text = await response.text();
  expect(response.status(), text).toBe(status);
  return (text ? JSON.parse(text) : undefined) as T;
}

test('issue extras support progress, participation, external references and properties in both card layouts', async ({page, browser, baseURL, administrator}) => {
  test.setTimeout(180_000);
  const {request} = page;
  const headers = await signIn(request, administrator, baseURL!);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const project = await payload<Project>(await request.post('/api/projects', {
    headers, data: {key: projectKey('TERM'), name: 'Южный терминал'},
  }), 201);
  const projectPath = '/projects/' + project.id;
  const path = '/api' + projectPath;
  const options = await payload<IssueOptions>(await request.get(path + '/issue-options'), 200);
  const epic = await payload<Issue>(await request.post(path + '/issues', {
    headers, data: {
      title: 'Проверить новую схему приёмки грузов',
      description: 'Сверить накладные двух поставщиков и согласовать ночную приёмку с диспетчерской.',
      typeId: options.types.find(({epic}) => epic)!.id,
      extensions: {
        startDate: '2027-02-19', environment: 'Контур «Южный склад», Firefox ESR, терминал выдачи № 23.',
        epicName: 'Приёмка поставок', epicColor: '#6554c0', epicStatus: 'in_progress',
      },
    },
  }), 201);
  const issuePath = '/browse/' + epic.key;
  const done = options.statuses.find(({category}) => category === 'done')!.id;
  await payload<Issue>(await request.post(path + '/issues', {
    headers, data: {title: 'Сверить реестр поставщиков', parentId: epic.id, statusId: done},
  }), 201);
  const child = await payload<Issue>(await request.post(path + '/issues', {
    headers, data: {title: 'Обновить пропуска на въезд', parentId: epic.id},
  }), 201);

  const watcher = {name: 'Пример Наблюдателя', email: uniqueEmail('warehouse'), password: 'Длинный-Пароль-417'};
  const invite = await payload<{userId: string; url: string}>(await request.post('/api/invites', {
    headers, data: {name: watcher.name, email: watcher.email},
  }), 201);
  const guest = await browser.newContext({baseURL});
  try {
    await payload(await guest.request.post('/api/invites/accept', {
      headers, data: {token: new URL(invite.url).searchParams.get('token'), password: watcher.password},
    }), 204);
    await signIn(guest.request, watcher, baseURL!);
    await payload(await request.post(path + '/members', {
      headers, data: {userId: invite.userId, role: 'viewer'},
    }), 201);

    await page.goto(issuePath);
    await expect(page.getByRole('heading', {name: epic.title})).toBeVisible();
    await expect(page.getByRole('progressbar', {name: 'Выполнено 1 из 2'})).toBeVisible();
    await expect(page.getByText('Создатель', {exact: true})).toBeVisible();
    await expect(page.getByText('Приёмка поставок', {exact: true})).toBeVisible();
    await expect(page.getByText('Контур «Южный склад», Firefox ESR, терминал выдачи № 23.')).toBeVisible();

    const editEnvironment = page.getByRole('button', {name: 'Изменить поле «Окружение»', exact: true});
    await editEnvironment.focus();
    await editEnvironment.press('Enter');
    await expect(page.getByLabel('Окружение', {exact: true})).toBeFocused();
    await page.getByLabel('Окружение', {exact: true}).fill('Контур «Ночная выдача». Оператор использует терминал № 17.');
    await page.locator('.issue-detail-row').filter({hasText: 'Окружение'}).getByRole('button', {name: 'Сохранить'}).click();
    await expect(editEnvironment).toBeFocused();
    await expect(page.getByText('Контур «Ночная выдача». Оператор использует терминал № 17.').first()).toBeVisible();

    const flag = page.getByRole('button', {name: 'Отметить блокер', exact: true});
    await flag.click();
    let dialog = page.getByRole('dialog', {name: 'Отметить блокер'});
    await dialog.getByLabel('Комментарий к блокеру').fill('Не хватает допусков к ночной разгрузке.');
    await captureScreen(page, 'issue-extras', 'flag-dialog');
    await dialog.getByRole('button', {name: 'Отметить блокер'}).click();
    await expect(page.getByRole('button', {name: 'Снять флаг'})).toBeFocused();
    await expect(page.getByText('Не хватает допусков к ночной разгрузке.')).toBeVisible();
    await expect(page.locator('.issue-title-block')).toHaveAttribute('data-issue-flagged', 'true');

    const addLink = page.getByRole('button', {name: 'Добавить внешнюю ссылку'});
    await addLink.click();
    dialog = page.getByRole('dialog', {name: 'Добавить внешнюю ссылку'});
    await dialog.getByLabel('Адрес ссылки').fill('https://warehouse.example.test/manifests/391');
    await dialog.getByLabel('Название ссылки').fill('Накладная № 391');
    await captureScreen(page, 'issue-extras', 'remote-link-dialog');
    await dialog.getByRole('button', {name: 'Сохранить'}).click();
    const remoteLink = page.getByRole('link', {name: 'Накладная № 391'});
    await expect(remoteLink).toHaveAttribute('href', 'https://warehouse.example.test/manifests/391');
    await expect(remoteLink).toHaveAttribute('rel', 'noopener noreferrer');

    await page.getByText('Свойства задачи', {exact: true}).click();
    await page.getByRole('button', {name: 'Добавить свойство'}).click();
    dialog = page.getByRole('dialog', {name: 'Добавить свойство'});
    await dialog.getByLabel('Ключ свойства').fill('приёмка');
    await dialog.getByLabel('Значение в JSON').fill('{');
    await dialog.getByRole('button', {name: 'Сохранить'}).click();
    await expect(dialog.getByRole('alert')).toHaveText('Исправьте синтаксис JSON и сохраните снова.');
    await dialog.getByLabel('Значение в JSON').fill('{"ворота":17,"проверено":true}');
    await captureScreen(page, 'issue-extras', 'property-editor');
    await dialog.getByRole('button', {name: 'Сохранить'}).click();
    await page.getByRole('button', {name: 'приёмка', exact: true}).click();
    dialog = page.getByRole('dialog', {name: 'Изменить свойство'});
    await expect(dialog.getByLabel('Значение в JSON')).toHaveValue(/"ворота": 17/);
    const version = await payload<{id: string}>(await request.post(path + '/versions', {
      headers, data: {name: 'Ночная приёмка 2.1'},
    }), 201);
    const propertyList = '/api/issues/' + epic.key + '/properties';
    const refreshed = page.waitForResponse((result) => new URL(result.url()).pathname === propertyList);
    await payload(await request.post(path + '/versions/' + version.id + '/release', {headers, data: {}}), 200);
    await refreshed;
    await expect(page.locator('.issue-extras-property-key').filter({hasText: 'приёмка'})).toBeAttached();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', {name: 'приёмка', exact: true})).toBeFocused();

    await page.getByRole('button', {name: 'Список наблюдателей'}).click();
    dialog = page.getByRole('dialog', {name: 'Список наблюдателей'});
    await dialog.getByLabel('Найти участника').fill('Наблюдателя');
    await dialog.getByLabel('Наблюдатель', {exact: true}).selectOption(invite.userId);
    await dialog.getByRole('button', {name: 'Добавить наблюдателя'}).click();
    await expect(dialog.getByRole('listitem').filter({hasText: watcher.name})).toBeVisible();
    await captureScreen(page, 'issue-extras', 'watchers');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', {name: 'Список наблюдателей'})).toBeFocused();

    const guestPage = await guest.newPage();
    await guestPage.goto(issuePath);
    await expect(guestPage.getByRole('button', {name: 'Снять флаг'})).toHaveCount(0);
    await expect(guestPage.getByRole('button', {name: 'Добавить внешнюю ссылку'})).toHaveCount(0);
    const vote = guestPage.getByRole('button', {name: 'Голосовать', exact: true});
    await vote.click();
    await expect(guestPage.getByRole('button', {name: 'Отменить голос'})).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('button', {name: 'Голосов: 1'}).click();
    dialog = page.getByRole('dialog', {name: 'Голосовавшие'});
    await expect(dialog.getByRole('listitem').filter({hasText: watcher.name})).toBeVisible();
    await captureScreen(page, 'issue-extras', 'voters');
    await page.keyboard.press('Escape');

    await payload(await request.patch('/api/issues/' + child.key, {headers, data: {statusId: done}}), 200);
    await guestPage.goto('/browse/' + child.key);
    const closedVote = guestPage.getByRole('button', {name: 'Голосовать', exact: true});
    await expect(closedVote).toBeDisabled();
    await expect(closedVote).toHaveAccessibleDescription('Голосование закрыто: задача решена.');
    const closedScreens = await captureScreen(guestPage, 'issue-extras', 'resolved-voting');
    for (const findings of Object.values(closedScreens)) expect(findings.truncated).toEqual([]);

    await captureScreen(page, 'issue-extras', 'issue-card');
    await page.goto(projectPath + '/issues?issue=' + epic.key);
    await expect(page.locator('.issue-side-panel')).toContainText(epic.title);
    await captureScreen(page, 'issue-extras', 'issue-preview');

    const propertyField = 'issue.property[приёмка].ворота';
    await page.goto('/search?' + new URLSearchParams({
      q: 'project = ' + project.key + ' AND ' + propertyField + ' >= 15 ORDER BY key DESC',
    }));
    await expect(page.getByRole('main').getByRole('link', {name: epic.title, exact: true})).toBeVisible();

    await payload(await request.put('/api/issues/' + child.key + '/flag', {headers, data: {}}), 200);
    const board = await payload<Board>(await request.post(path + '/boards', {
      headers, data: {kind: 'kanban', name: 'Выдача грузов'},
    }), 201);
    await page.goto(projectPath + '/boards?board=' + board.id);
    await expect(page.locator('.board-card').filter({hasText: child.key})).toHaveAttribute('data-issue-flagged', 'true');
    await captureScreen(page, 'issue-extras', 'board-flag');

    const scrum = await payload<Board>(await request.post(path + '/boards', {
      headers, data: {kind: 'scrum', name: 'Приёмка терминала'},
    }), 201);
    await page.goto(projectPath + '/boards?board=' + scrum.id + '&view=backlog');
    await expect(page.locator('.backlog-epic-entry').filter({hasText: epic.key})).toContainText('Приёмка поставок');
    const backlog = await captureScreen(page, 'issue-extras', 'backlog-epic');
    for (const findings of Object.values(backlog)) expect(findings.truncated).toEqual([]);

    await page.goto(projectPath + '/settings/properties');
    await expect(page.getByRole('region', {name: 'Свойства проекта'})).toBeVisible();
    await expect(page.getByRole('link', {name: 'Свойства проекта', exact: true})).toHaveAttribute('aria-current', 'page');
    await captureScreen(page, 'issue-extras', 'project-properties');

    await page.goto('/profile');
    await page.getByText('Свойства профиля', {exact: true}).click();
    await expect(page.getByRole('button', {name: 'Добавить свойство'})).toBeVisible();
    await captureScreen(page, 'issue-extras', 'profile-properties');

    await page.goto(projectPath + '/issues');
    await page.locator('.topbar').getByRole('button', {name: 'Создать задачу'}).click();
    dialog = page.getByRole('dialog', {name: 'Создать задачу'});
    await dialog.getByLabel('Тип', {exact: true}).selectOption(options.types.find(({epic}) => epic)!.id);
    await dialog.getByLabel('Заголовок').fill('Подготовить приёмку скоропортящихся грузов');
    await dialog.getByLabel('Дата начала').fill('21.02.2027');
    await dialog.getByLabel('Окружение').fill('Холодильный терминал № 4.');
    await dialog.getByLabel('Название эпика').fill('Приёмка холодильного терминала');
    await dialog.getByLabel('Цвет эпика').selectOption('#147b81');
    await dialog.getByLabel('Готовность эпика').selectOption('todo');
    await captureScreen(page, 'issue-extras', 'create-epic');
    await dialog.getByRole('button', {name: 'Создать задачу'}).click();
    await expect(page.getByRole('heading', {name: 'Подготовить приёмку скоропортящихся грузов'})).toBeVisible();
    await expect(page.getByText('Приёмка холодильного терминала', {exact: true})).toBeVisible();
    expect(errors).toEqual([]);
  } finally {
    await guest.close();
  }
});
