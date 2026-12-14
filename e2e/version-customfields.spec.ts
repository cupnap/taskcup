import {saveEvidenceScreenshot} from './screenshots';
import {type APIResponse, type Locator, type Page} from '@playwright/test';
import type {Project} from '../packages/shared/src';
import {expect, projectKey, signIn, test} from './fixtures';

test.use({locale: 'ru-RU'});

async function read<T>(response: APIResponse, status: number): Promise<T> {
  const text = await response.text();
  expect(response.status(), text).toBe(status);
  return JSON.parse(text) as T;
}

async function capture(page: Page, surface: string, anchor?: Locator) {
  const viewport = page.viewportSize();
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: width === 390 ? 844 : 960});
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({colorScheme, reducedMotion: 'reduce'});
      await page.evaluate(() => document.fonts.ready);
      await anchor?.scrollIntoViewIfNeeded();
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await saveEvidenceScreenshot(page, 'version-customfield-' + surface + '-ru-' + width + '-' + colorScheme + '.png');
    }
  }
  if (viewport) await page.setViewportSize(viewport);
  await page.emulateMedia({colorScheme: 'light'});
}

test('project custom field settings and issue forms select one or several versions with the keyboard', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  await expect(await page.request.patch('/api/profile', {headers, data:{name:administrator.name,language:'ru',theme:'system'}})).toBeOK();
  const project = await read<Project>(await page.request.post('/api/projects', {
    headers, data:{key:projectKey('VPK'),name:'Обновление складских терминалов'},
  }), 201);
  const path = '/projects/' + project.id;
  for (const name of ['Приёмка северного терминала', 'Синхронизация считывателей']) {
    await read(await page.request.post('/api' + path + '/versions', {headers, data:{name}}), 201);
  }
  await page.goto(path + '/settings/custom-fields');
  for (const [name, kind] of [['Целевая версия', 'version'], ['Совместимые версии', 'versions']] as const) {
    await page.getByRole('button', {name:'Создать поле', exact:true}).click();
    const dialog = page.getByRole('dialog', {name:'Создать поле'});
    await dialog.getByLabel('Название поля').fill(name);
    await dialog.getByLabel('Тип значения').selectOption(kind);
    if (kind === 'version') {
      const trigger = dialog.getByRole('button', {name:'Значение по умолчанию', exact:true});
      await trigger.focus();
      await page.keyboard.press('Enter');
      const search = dialog.getByRole('searchbox', {name:'Поиск версий'});
      await expect(search).toBeFocused();
      await search.fill('Приёмка');
      const choice = dialog.getByRole('button', {name:/Приёмка северного терминала/});
      await expect(choice).toBeVisible();
      await capture(page, 'settings');
      await choice.focus();
      await page.keyboard.press('Enter');
      await expect(trigger).toBeFocused();
    }
    await dialog.getByRole('button', {name:'Сохранить', exact:true}).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText(name, {exact:true})).toBeVisible();
  }
  await page.getByRole('button', {name:'Создать задачу', exact:true}).click();
  const create = page.getByRole('dialog', {name:'Создать задачу'});
  await create.getByLabel('Заголовок', {exact:true}).fill('Проверить переход на новые версии прошивки');
  await expect(create.getByText('Приёмка северного терминала', {exact:true})).toBeVisible();
  await create.getByRole('button', {name:'Создать задачу', exact:true}).click();
  await expect(page).toHaveURL(new RegExp('/browse/' + project.key + '-[0-9]+$'));
  const defaults = page.getByRole('link', {name:'Приёмка северного терминала', exact:true});
  await expect(defaults).toBeVisible();
  await page.getByRole('button', {name:'Изменить поле «Совместимые версии»'}).click();
  const picker = page.getByRole('button', {name:'Совместимые версии', exact:true});
  await expect(picker).toBeFocused();
  await page.keyboard.press('Enter');
  const found = page.getByRole('searchbox', {name:'Поиск версий'});
  await expect(found).toBeFocused();
  for (const name of [/Приёмка северного терминала/, /Синхронизация считывателей/]) {
    const checkbox = page.getByRole('checkbox', {name});
    await checkbox.focus();
    await page.keyboard.press('Space');
    await expect(checkbox).toBeChecked();
  }
  await capture(page, 'issue-picker', found);
  await page.keyboard.press('Escape');
  await expect(picker).toBeFocused();
  await page.getByRole('button', {name:'Сохранить', exact:true}).click();
  await expect(page.getByRole('link', {name:'Синхронизация считывателей', exact:true})).toBeVisible();
  await expect(defaults).toHaveCount(2);
});
