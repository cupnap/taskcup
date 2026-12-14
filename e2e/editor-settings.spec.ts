import {saveEvidenceScreenshot} from './screenshots';
import type { Page } from '@playwright/test';
import { expect, test, projectKey, signIn } from './fixtures';
import { join } from 'node:path';

test.use({trace:'off', locale:'ru-RU'});

async function capture(page: Page, screen: string, fullPage = true) {
  const viewport = page.viewportSize();
  for (const width of [1440,390]) {
    await page.setViewportSize({width,height:width===390 ? 844 : 960});
    for (const theme of ['light','dark'] as const) {
      await page.emulateMedia({colorScheme:theme,reducedMotion:'reduce'});
      await expect(page.locator('html')).toHaveAttribute('lang','ru');
      await page.evaluate(() => document.fonts.ready);
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await saveEvidenceScreenshot(page, join('settings-screens', 'editor-'+screen+'-ru-'+width+'-'+theme+'.png'), {
        animations:'disabled', fullPage
      });
    }
  }
  if (viewport) await page.setViewportSize(viewport);
  await page.emulateMedia({colorScheme:'light'});
}

test('a project administrator picks field renderers and manages checklist templates from project settings', async ({page, baseURL, administrator}) => {
  page.setDefaultTimeout(10000);
  const headers = await signIn(page.request, administrator, baseURL!);
  expect((await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}})).status()).toBe(200);
  const created = await page.request.post('/api/projects',{headers,data:{key:projectKey('ED'),name:'Сервис доставки заказов'}});
  expect(created.status()).toBe(201);
  const project = await created.json() as {id:string};
  const api = '/api/projects/'+project.id;

  await page.goto('/projects/'+project.id+'/settings/text-fields');
  const projectSettings = page.getByRole('navigation',{name:'Настройки проекта'});
  await expect(projectSettings.getByRole('link',{name:'Текстовые поля'})).toHaveAttribute('aria-current','page');
  await expect(page.getByRole('heading',{name:'Текстовые поля'})).toBeVisible();
  await page.setViewportSize({width:390,height:844});
  await page.getByRole('button',{name:'Текстовые поля'}).click();
  await expect(projectSettings.getByRole('link',{name:'Шаблоны чеклистов'})).toBeInViewport();
  for (const theme of ['light','dark'] as const) {
    await page.emulateMedia({colorScheme:theme,reducedMotion:'reduce'});
    await saveEvidenceScreenshot(page, join('settings-screens', 'editor-settings-menu-ru-390-'+theme+'.png'), {animations:'disabled'});
  }
  await page.getByRole('button',{name:'Текстовые поля'}).click();
  await page.setViewportSize({width:1440,height:960});
  const comments = page.getByRole('group',{name:'Комментарии'});
  await expect(comments.getByRole('radio',{name:/Визуальный редактор/})).toBeChecked();
  await capture(page,'text-fields');
  await comments.getByRole('radio',{name:/Визуальный редактор/}).focus();
  await page.keyboard.press('ArrowDown');
  await expect(comments.getByRole('radio',{name:/Простой текст/})).toBeChecked();
  const saveRenderer = page.getByRole('button',{name:'Сохранить изменения'});
  await expect(saveRenderer).toBeDisabled();
  await expect(page.getByText(/форматирование будет потеряно/)).toBeVisible();
  await capture(page,'text-fields-confirm');
  await page.getByRole('checkbox',{name:'Подтверждаю переход на простой текст'}).focus();
  await page.keyboard.press('Space');
  await expect(saveRenderer).toBeEnabled();
  await saveRenderer.click();
  await expect(page.getByRole('status').filter({hasText:'Изменения сохранены'})).toBeVisible();
  expect(await (await page.request.get(api+'/editor-settings')).json()).toEqual({renderers:{description:'rich',comment:'plain'}});
  expect((await page.request.patch(api+'/editor-settings',{headers,data:{renderers:{description:'plain'},confirmLoss:true}})).status()).toBe(200);
  await expect(page.getByRole('group',{name:'Описание задачи'}).getByRole('radio',{name:/Простой текст/})).toBeChecked();
  await capture(page,'text-fields-plain');

  await page.getByRole('link',{name:'Шаблоны чеклистов'}).click();
  await expect(page.getByText('Шаблонов пока нет')).toBeVisible();
  await capture(page,'templates-empty');
  await page.getByRole('button',{name:'Создать шаблон'}).first().click();
  const dialog = page.getByRole('dialog',{name:'Создать шаблон'});
  await expect(dialog.getByLabel('Название')).toBeFocused();
  await dialog.getByLabel('Название').fill('Приёмка релиза');
  await dialog.getByLabel('Пункты').fill('Проверить миграции на копии базы\n\nОбновить журнал изменений\nСогласовать окно выкладки с поддержкой\nПрогнать smoke-тесты');
  await expect(dialog.getByText('4 из 100')).toBeVisible();
  await capture(page,'templates-dialog',false);
  await dialog.getByRole('button',{name:'Сохранить изменения'}).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('4 пункта')).toBeVisible();

  expect((await page.request.post(api+'/checklist-templates',{headers,data:{
    name:'Онбординг нового сотрудника в команду поддержки', items:['Выдать ноутбук и доступы','Назначить наставника'],
  }})).status()).toBe(201);
  await expect(page.getByText('Онбординг нового сотрудника в команду поддержки')).toBeVisible();
  await capture(page,'templates-list');

  await page.getByRole('button',{name:'Изменить шаблон «Онбординг нового сотрудника в команду поддержки»'}).click();
  const edit = page.getByRole('dialog',{name:'Изменить шаблон'});
  await edit.getByLabel('Название').fill('приёмка РЕЛИЗА');
  await edit.getByRole('button',{name:'Сохранить изменения'}).click();
  await expect(edit.getByRole('alert')).toHaveText('Шаблон с таким названием уже есть в проекте.');
  await capture(page,'templates-conflict',false);
  await page.keyboard.press('Escape');
  await expect(edit).toHaveCount(0);

  await page.getByRole('button',{name:'Удалить шаблон «Приёмка релиза»'}).click();
  const confirm = page.getByRole('dialog',{name:'Удалить шаблон'});
  await expect(confirm.getByText('Чеклисты, уже вставленные в задачи, не изменятся.')).toBeVisible();
  await capture(page,'templates-delete',false);
  await confirm.getByRole('button',{name:'Удалить'}).click();
  await expect(confirm).toHaveCount(0);
  await expect(page.getByText('Приёмка релиза')).toHaveCount(0);
  const list = await (await page.request.get(api+'/checklist-templates')).json() as {items:{name:string}[]};
  expect(list.items.map(item => item.name)).toEqual(['Онбординг нового сотрудника в команду поддержки']);
});
