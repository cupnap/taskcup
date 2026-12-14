import type {Locator,Page} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import {expect, projectKey, signIn, test} from './fixtures';
import {captureScreen} from './screen-audit';

test.use({trace:'off',locale:'ru-RU'});

async function capture(page:Page,screen:string,anchor:Locator) {
  for (const report of Object.values(await captureScreen(page,'process',screen,undefined,()=>anchor.scrollIntoViewIfNeeded())))
    expect(report.truncated).toEqual([]);
}

test('workflow and automation editors expose app modules and localized configuration controls',async ({page,administrator,baseURL})=>{
  const headers=await signIn(page.request,administrator,baseURL!);
  expect((await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}})).status()).toBe(200);
  const created=await page.request.post('/api/projects',{headers,data:{name:'Региональная доставка',key:projectKey('PRO')}});
  expect(created.status()).toBe(201);
  const {id}=await created.json() as {id:string};
  const project='/projects/'+id;
  const installationId=randomUUID();
  const entry=(kind:string,moduleKey:string,ru:string,en:string)=>({kind,pluginKey:'dispatch-rules',moduleKey,installationId,title:{ru,en}});
  await page.route('**/workflow/plugin-modules?**',route=>route.fulfill({json:{nextCursor:null,items:[
    entry('conditions','open-route','Маршрут активен','Route active'),
    entry('validators','verify-route','Проверка маршрута','Check route'),
    entry('postFunctions','log-route','Журнал доставки','Delivery log'),
  ]}}));
  await page.route('**/automation/plugin-actions?**',route=>route.fulfill({json:{nextCursor:null,items:[
    entry('automationActions','report-route','Сводка для диспетчерской','Dispatcher report'),
  ]}}));
  await page.goto(project+'/settings/workflow');
  await page.getByRole('button',{name:'Создать черновик'}).press('Enter');
  await page.getByRole('button',{name:'Добавить переход'}).press('Enter');
  const dialog=page.getByRole('dialog',{name:'Добавить переход'});
  const conditions=dialog.getByRole('group',{name:'Условия',exact:true});
  await conditions.getByRole('button',{name:'Добавить модуль плагина'}).press('Enter');
  await expect(conditions.getByLabel('Модуль плагина')).toHaveValue('dispatch-rules/open-route');
  const validators=dialog.getByRole('group',{name:'Проверки',exact:true});
  await validators.getByRole('button',{name:'Добавить модуль плагина'}).press('Enter');
  await expect(validators.getByLabel('Модуль плагина')).toHaveValue('dispatch-rules/verify-route');
  const unavailable=validators.getByLabel('Если плагин недоступен');
  await expect(unavailable).toHaveValue('deny');
  await unavailable.selectOption('skip');
  await expect(unavailable).toHaveValue('skip');
  await validators.getByText('Параметры модуля',{exact:true}).press('Enter');
  await validators.getByRole('button',{name:'Добавить параметр'}).press('Enter');
  await validators.getByRole('textbox',{name:'Параметр',exact:true}).fill('region');
  await validators.getByRole('textbox',{name:'Значение',exact:true}).fill('Севилья');
  await capture(page,'workflow-app-rules',validators.getByLabel('Модуль плагина'));

  await page.goto(project+'/settings/automation');
  await page.getByRole('button',{name:'Создать правило'}).press('Enter');
  await expect(page.getByLabel('Название правила')).toBeFocused();
  await page.getByLabel('Название правила').fill('Сводка по последнему рейсу');
  const kind=page.getByLabel('Тип шага');
  await expect(kind.locator('option',{hasText:'Действие плагина'})).toHaveCount(1);
  await kind.selectOption('pluginAction');
  await page.getByLabel('Модуль плагина').selectOption('dispatch-rules/report-route');
  await page.getByText('Параметры модуля',{exact:true}).press('Enter');
  await page.getByRole('button',{name:'Добавить параметр'}).press('Enter');
  await page.getByRole('textbox',{name:'Параметр',exact:true}).fill('department');
  await page.getByRole('textbox',{name:'Значение',exact:true}).fill('Склад');
  await capture(page,'automation-app-action',page.getByLabel('Модуль плагина'));
});
