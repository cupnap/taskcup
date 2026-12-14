import type {Page} from '@playwright/test';
import {expect, projectKey, signIn, test} from './fixtures';
import {captureScreen} from './screen-audit';

test.use({locale: 'ru-RU'});

async function capture(page: Page, name: string) {
  const report = await captureScreen(page, 'categories', name);
  for (const [variant, findings] of Object.entries(report)) {
    expect(findings.truncated, name + ' ' + variant).toEqual([]);
    expect(findings.nativeControls, name + ' ' + variant).toEqual([]);
  }
}

test('project settings, grouped category list and work item category support keyboard editing', async ({page, baseURL, administrator}) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const headers = await signIn(page.request, administrator, baseURL!);
  expect((await page.request.patch('/api/profile', {
    headers, data: {name: administrator.name, language: 'ru', theme: 'system'},
  })).status()).toBe(200);
  const created = await page.request.post('/api/projects', {
    headers, data: {key: projectKey('CAT'), name: 'Поставки'},
  });
  expect(created.status(), await created.text()).toBe(201);
  const {id} = await created.json() as {id: string};
  const project = '/projects/' + id;
  await page.goto(project + '/settings');
  await page.locator('#project-settings-nav').getByRole('link', {name: 'Категории'}).click();
  await expect(page.getByRole('heading', {name: 'Категории'})).toBeVisible();
  await expect(page.getByRole('heading', {name: 'Категорий пока нет'})).toBeVisible();
  await capture(page, 'settings-empty');

  const add = page.getByRole('button', {name: 'Создать категорию'});
  await add.press('Enter');
  const editor = page.getByRole('dialog', {name: 'Создать категорию'});
  await expect(editor.getByLabel('Название категории')).toBeFocused();
  await editor.getByLabel('Название категории').fill('Возврат отправлений');
  await editor.getByRole('button', {name: '#128073'}).press('Enter');
  await expect(editor.getByLabel('Цвет', {exact: true})).toHaveValue('#128073');
  await capture(page, 'settings-editor');
  await editor.getByRole('button', {name: 'Сохранить'}).click();
  await expect(editor).toHaveCount(0);
  await expect(add).toBeFocused();
  await expect(page.getByRole('list', {name: 'Категории'})).toContainText('Возврат отправлений');
  await capture(page, 'settings');

  const choices = await page.request.get('/api' + project + '/categories/options', {headers});
  const {items: [category]} = await choices.json() as {items: {id: string}[]};
  expect(category).toBeTruthy();
  const issue = await page.request.post('/api' + project + '/issues', {
    headers, data: {title: 'Проверить трек-номер отправления', extensions: {category: category!.id}},
  });
  expect(issue.status(), await issue.text()).toBe(201);
  const {key} = await issue.json() as {key: string};
  const another = await page.request.post('/api' + project + '/issues', {
    headers, data: {title: 'Зарегистрировать поступление'},
  });
  expect(another.status(), await another.text()).toBe(201);

  await page.goto(project + '/issues?columns=number,title,category');
  const grouping = page.getByRole('checkbox', {name: 'Группировать по категории'});
  await grouping.press('Space');
  await expect(grouping).toBeChecked();
  await expect(page.getByRole('rowheader', {name: 'Возврат отправлений'})).toBeVisible();
  await expect(page.getByRole('rowheader', {name: 'Без категории'})).toBeVisible();
  await capture(page, 'list-grouped');
  await page.getByRole('combobox', {name: 'Категория', exact: true}).selectOption(category!.id);
  await expect(page.getByText('Зарегистрировать поступление', {exact: true})).toHaveCount(0);

  await page.goto('/browse/' + key);
  await expect(page.getByText('Возврат отправлений', {exact: true})).toBeVisible();
  const edit = page.getByRole('button', {name: 'Изменить поле «Категория»'});
  await edit.press('Enter');
  const picker = page.getByRole('combobox', {name: 'Категория', exact: true});
  await expect(picker).toBeFocused();
  await picker.selectOption('');
  await capture(page, 'issue-editor');
  await page.getByRole('button', {name: 'Сохранить', exact: true}).click();
  await expect(edit).toBeFocused();
  await expect(page.getByText('Без категории', {exact: true})).toBeVisible();
  expect(errors).toEqual([]);
});
