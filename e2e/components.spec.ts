import type {Page} from '@playwright/test';
import {expect, projectKey, signIn, test} from './fixtures';
import {captureScreen} from './screen-audit';

test.use({locale: 'ru-RU', actionTimeout: 10_000});

async function inspectScreens(page: Page, name: string) {
  const variants = await captureScreen(page, 'components', name);
  for (const [variant, finding] of Object.entries(variants))
    expect(finding.truncated, name + ' ' + variant).toEqual([]);
}

test('project settings manage components and issue forms preserve archived links', async ({page, baseURL, administrator}) => {
  test.setTimeout(150_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const headers = await signIn(page.request, administrator, baseURL!);
  expect((await page.request.patch('/api/profile', {
    headers, data: {name: administrator.name, language: 'ru', theme: 'system'},
  })).status()).toBe(200);
  const created = await page.request.post('/api/projects', {
    headers, data: {key: projectKey('CMP'), name: 'Логистика и доставка'},
  });
  expect(created.status(), await created.text()).toBe(201);
  const {id} = await created.json() as {id: string};
  const project = '/projects/' + id;

  await page.goto(project + '/settings');
  await page.locator('#project-settings-nav').getByRole('link', {name: 'Компоненты'}).click();
  await expect(page.getByRole('heading', {name: 'Компоненты', exact: true})).toBeVisible();
  await expect(page.getByText('Компонентов пока нет', {exact: true})).toBeVisible();
  await inspectScreens(page, 'settings-empty');
  const add = page.getByRole('button', {name: 'Создать компонент'});
  await add.press('Enter');
  const create = page.getByRole('dialog', {name: 'Создать компонент'});
  const name = create.getByLabel('Название', {exact: true});
  await expect(name).toBeFocused();
  await name.fill('Городская доставка');
  await create.getByLabel('Описание', {exact: true}).fill('Курьерские маршруты, интервалы доставки и повторные выезды.');
  await create.getByLabel('Руководитель компонента', {exact: true}).selectOption({label: administrator.name});
  await create.getByLabel('Исполнитель по умолчанию', {exact: true}).selectOption('componentLead');
  await inspectScreens(page, 'editor');
  await create.getByRole('button', {name: 'Создать компонент', exact: true}).click();
  await expect(create).toHaveCount(0);
  await expect(add).toBeFocused();
  await expect(page.getByRole('row').filter({hasText: 'Городская доставка'})).toContainText(administrator.name);
  for (const item of [
    {name: 'Обмены и возвраты', description: 'Проверка заявок на обмен и возврат отправлений.'},
    {name: 'Междугородние рейсы', description: 'Графики магистральных перевозок и сверка накладных.', archived: true},
  ]) {
    const reply = await page.request.post('/api' + project + '/components', {headers, data: {name: item.name, description: item.description}});
    expect(reply.status(), await reply.text()).toBe(201);
    if (item.archived) {
      const component = await reply.json() as {id: string};
      expect((await page.request.patch('/api' + project + '/components/' + component.id, {
        headers, data: {archived: true},
      })).status()).toBe(200);
    }
  }
  await page.reload();
  const search = page.getByRole('searchbox', {name: 'Поиск компонентов'});
  await search.fill('возвраты');
  await expect(page.getByRole('row').filter({hasText: 'Обмены и возвраты'})).toBeVisible();
  await expect(page.getByRole('row').filter({hasText: 'Городская доставка'})).toHaveCount(0);
  await search.clear();
  await expect(page.getByRole('row').filter({hasText: 'Междугородние рейсы'})).toContainText('В архиве');
  const assignee = page.getByLabel('Исполнитель по умолчанию в проекте');
  for (const value of ['projectLead', 'unassigned']) {
    await assignee.selectOption(value);
    const updated = page.waitForResponse(res =>
      new URL(res.url()).pathname === '/api' + project + '/components/settings' && res.request().method() === 'PATCH',
    );
    await page.getByRole('button', {name: 'Сохранить настройку проекта'}).click();
    const result = await updated;
    expect(result.status(), await result.text()).toBe(200);
    expect(await result.json()).toEqual({projectDefaultAssignee: value});
    await expect(page.getByText('Изменения сохранены', {exact: true})).toBeVisible();
  }

  await page.getByRole('button', {name: 'Создать задачу', exact: true}).click();
  const issue = page.getByRole('dialog', {name: 'Создать задачу'});
  await issue.getByLabel('Заголовок').fill('Уточнить график вечернего курьера');
  await expect(issue.getByLabel('Исполнитель', {exact: true})).toHaveValue('');
  await issue.getByText('Выбрать компоненты', {exact: true}).click();
  await issue.getByRole('checkbox', {name: 'Городская доставка', exact: true}).check();
  await issue.getByRole('checkbox', {name: 'Обмены и возвраты', exact: true}).check();
  await expect(issue.getByRole('checkbox', {name: 'Междугородние рейсы', exact: true})).toHaveCount(0);
  await issue.getByRole('button', {name: 'Создать задачу', exact: true}).focus();
  await inspectScreens(page, 'issue-create');
  const issueCreated = page.waitForResponse(res => new URL(res.url()).pathname === '/api' + project + '/issues' &&
    res.request().method() === 'POST');
  await issue.getByRole('button', {name: 'Создать задачу', exact: true}).click();
  const ticket = await issueCreated;
  expect(ticket.status(), await ticket.text()).toBe(201);
  const {key, assignee: assigned} = await ticket.json() as {key: string; assignee: {name: string}};
  expect(assigned.name).toBe(administrator.name);
  await expect(page.getByRole('heading', {name: 'Уточнить график вечернего курьера'})).toBeVisible();
  await expect(page.getByText('Городская доставка', {exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'Изменить поле «Компоненты»'}).click();
  const issueFields = page.getByRole('region', {name: 'Поля задачи'});
  await issueFields.getByRole('button', {name: 'Убрать «Обмены и возвраты»', exact: true}).click();
  await issueFields.getByRole('button', {name: 'Сохранить', exact: true}).click();
  await expect(issueFields.getByRole('button', {name: 'Изменить поле «Компоненты»'})).toBeFocused();

  await page.goto(project + '/settings/components');
  const row = page.getByRole('row').filter({hasText: 'Городская доставка'});
  const actions = (value: string) => page.getByRole('button', {name: 'Действия для «' + value + '»'});
  const linked = row.getByRole('link', {name: 'Задачи компонента «Городская доставка»: 1'});
  await expect(linked).toBeVisible();
  await inspectScreens(page, 'settings');
  await linked.click();
  await expect(page.getByText('Уточнить график вечернего курьера', {exact: true})).toBeVisible();
  await page.goBack();

  await actions('Городская доставка').press('Enter');
  await row.getByRole('button', {name: 'Изменить', exact: true}).press('Enter');
  const editor = page.getByRole('dialog', {name: 'Изменить «Городская доставка»'});
  await editor.press('Escape');
  await expect(actions('Городская доставка')).toBeFocused();
  await actions('Городская доставка').click();
  await row.getByRole('button', {name: 'Архивировать', exact: true}).click();
  await expect(row).toContainText('В архиве');
  await actions('Городская доставка').click();
  await row.getByRole('button', {name: 'Восстановить', exact: true}).click();
  await expect(row).not.toContainText('В архиве');
  await actions('Городская доставка').click();
  await row.getByRole('button', {name: 'Архивировать', exact: true}).click();
  await expect(row).toContainText('В архиве');
  await page.getByLabel('Состояние').selectOption('archived');
  await expect(page.getByRole('row').filter({hasText: 'Обмены и возвраты'})).toHaveCount(0);

  await page.goto('/browse/' + key);
  await expect(issueFields.getByText('Городская доставка', {exact: true})).toBeVisible();
  await issueFields.getByRole('button', {name: 'Изменить поле «Компоненты»'}).click();
  await expect(issueFields.getByText('Городская доставка', {exact: true})).toBeVisible();
  await expect(issueFields.getByRole('button', {name: 'Убрать «Городская доставка»', exact: true})).toHaveCount(0);
  await inspectScreens(page, 'issue-edit');

  await page.goto(project + '/settings/components');
  await actions('Городская доставка').click();
  await row.getByRole('button', {name: 'Объединить', exact: true}).click();
  const merge = page.getByRole('dialog', {name: 'Объединить «Городская доставка»'});
  await merge.getByLabel('Компонент для переноса').selectOption({label: 'Обмены и возвраты'});
  await inspectScreens(page, 'merge');
  await merge.getByRole('button', {name: 'Объединить', exact: true}).click();
  await expect(row).toHaveCount(0);
  await expect(page.getByRole('status').filter({hasText: 'Перенос завершён'})).toBeVisible();
  await expect(page.getByRole('link', {name: 'Задачи компонента «Обмены и возвраты»: 1'})).toBeVisible();
  await inspectScreens(page, 'merge-completed');
  await page.goto('/browse/' + key);
  await expect(issueFields.getByText('Обмены и возвраты', {exact: true})).toBeVisible();

  await page.goto(project + '/settings/components');
  await actions('Междугородние рейсы').click();
  const archived = page.getByRole('row').filter({hasText: 'Междугородние рейсы'});
  await archived.getByRole('button', {name: 'Удалить', exact: true}).click();
  const remove = page.getByRole('dialog', {name: 'Удалить «Междугородние рейсы»?'});
  await expect(remove.getByRole('button', {name: 'Отмена'})).toBeFocused();
  await inspectScreens(page, 'delete');
  await remove.getByRole('button', {name: 'Удалить', exact: true}).click();
  await expect(archived).toHaveCount(0);
  await expect(add).toBeFocused();

  expect((await page.request.patch('/api/profile', {
    headers, data: {name: administrator.name, language: 'en', theme: 'system'},
  })).status()).toBe(200);
  await page.reload();
  await expect(page.getByRole('heading', {name: 'Components', exact: true})).toBeVisible();
  await expect(page.getByRole('button', {name: 'Create component'})).toBeVisible();
  expect(errors).toEqual([]);
});
