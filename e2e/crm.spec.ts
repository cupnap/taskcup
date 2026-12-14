import {randomUUID} from 'node:crypto';
import type {Page} from '@playwright/test';
import {expect,projectKey,signIn,test} from './fixtures';
import {captureScreen} from './screen-audit';

test.use({locale:'ru-RU',trace:'off'});
const affected=/crm-(?:row|fields|fieldset)/;

async function capture(page:Page,name:string,beforeCapture?:()=>Promise<void>) {
  const report=await captureScreen(page,'crm',name,['light','dark'],beforeCapture);
  for (const result of Object.values(report)) {
    expect.soft(result.truncated.filter(value=>affected.test(value))).toEqual([]);
    expect.soft(result.nativeControls).toEqual([]);
  }
}

test('CRM project settings keep credentials private, offer import, and reject stale edits',async ({page,administrator,baseURL})=>{
  test.setTimeout(180_000);
  const headers=await signIn(page.request,administrator,baseURL!);
  expect((await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}})).status()).toBe(200);
  const project=await page.request.post('/api/projects',{headers,data:{key:projectKey('CRM'),name:'Служба поддержки'}});
  expect(project.status()).toBe(201);
  const {id}=await project.json() as {id:string};
  const api='/api/projects/'+id;
  const account=await page.request.post('/api/service-accounts',{headers,data:{name:'Поддержка '+randomUUID().slice(0,8)}});
  expect(account.status()).toBe(201);
  const {id:actorId}=await account.json() as {id:string};
  expect((await page.request.post(api+'/members',{headers,data:{userId:actorId,role:'member'}})).status()).toBe(201);
  const options=await page.request.get(api+'/issue-options');
  const {types}=await options.json() as {types:{id:string;subtask:boolean;epic:boolean}[]};
  const typeId=types.find(type=>!type.subtask&&!type.epic)!.id;

  await page.goto('/projects/'+id+'/settings/crm');
  await expect(page.getByRole('heading',{name:'CRM и служба поддержки',exact:true})).toBeVisible();
  await expect(page.getByLabel('Настройки проекта').getByRole('link',{name:'CRM и поддержка',exact:true})).toHaveAttribute('aria-current','page');
  await expect(page.getByText('Нет подключений',{exact:true})).toBeVisible();
  await capture(page,'empty');

  const add=page.getByRole('button',{name:'Добавить подключение',exact:true});
  const dialog=page.getByRole('dialog');
  await add.focus();
  await page.keyboard.press('Enter');
  await expect(dialog.getByLabel('Название',{exact:true})).toBeFocused();
  await dialog.getByLabel('Название',{exact:true}).fill('Поддержка склада');
  await dialog.getByLabel('Сервис',{exact:true}).selectOption('zendesk');
  await dialog.getByLabel('HTTPS-адрес API',{exact:true}).fill('https://crm-fixture:9443');
  await dialog.getByLabel('Сервисная учётная запись',{exact:true}).selectOption(actorId);
  await dialog.getByLabel('Тип создаваемых задач',{exact:true}).selectOption(typeId);
  await dialog.getByLabel('Готово',{exact:true}).fill('solved');
  await dialog.getByLabel('Отправлять новые комментарии как внутренние заметки',{exact:true}).check();
  await dialog.getByLabel('Импортировать статусы и комментарии по вебхуку',{exact:true}).check();
  await capture(page,'connection-editor',async()=>{
    await dialog.locator('.chat-dialog-content').evaluate(content=>{content.scrollTop=0;});
    await expect(dialog.getByRole('heading',{name:'Добавить подключение',exact:true})).toBeInViewport();
    await expect(dialog.getByRole('button',{name:'Сохранить изменения',exact:true})).toBeInViewport();
  });
  await dialog.getByLabel('Токен',{exact:true}).fill('crm-screenshot-token-'+randomUUID());
  const created=page.waitForResponse(reply=>reply.url().endsWith('/crm/connections')&&reply.request().method()==='POST');
  await dialog.getByRole('button',{name:'Сохранить изменения',exact:true}).click();
  const result=await created;
  expect(result.status()).toBe(201);
  const {id:connectionId,version}=await result.json() as {id:string;version:number};
  await expect(dialog).toHaveCount(0);
  await expect(add).toBeFocused();
  await expect(page.getByText('Учётные данные сохранены',{exact:true})).toBeVisible();
  await capture(page,'connected');

  const importButton=page.getByRole('button',{name:'Импортировать запись',exact:true});
  await importButton.click();
  await expect(dialog.getByLabel('Идентификатор записи',{exact:true})).toBeFocused();
  await expect(dialog.getByLabel('Ключ существующей задачи',{exact:true})).toBeVisible();
  await capture(page,'import-dialog');
  await page.keyboard.press('Escape');
  await expect(importButton).toBeFocused();

  await page.getByRole('button',{name:'Изменить подключение',exact:true}).click();
  await expect(dialog.getByLabel('Способ авторизации',{exact:true})).toHaveValue('keep');
  await expect(dialog.getByLabel('Токен',{exact:true})).toHaveCount(0);
  const callback=dialog.getByLabel('Адрес вебхука CRM',{exact:true});
  await expect(callback).toHaveValue(new RegExp('/api/crm/hooks/'+connectionId+'$'));
  await expect(dialog.getByLabel('Адрес для изменений с токеном Taskcup',{exact:true}))
    .toHaveValue(new RegExp('/crm/connections/'+connectionId+'/changes$'));
  await capture(page,'webhook-settings',async()=>{
    await callback.scrollIntoViewIfNeeded();
    await expect(callback).toBeInViewport();
  });
  expect((await page.request.patch(api+'/crm/connections/'+connectionId,{headers,data:{version,enabled:false}})).status()).toBe(200);
  await dialog.getByRole('button',{name:'Сохранить изменения',exact:true}).click();
  await expect(dialog.getByRole('alert')).toHaveText('Настройки изменились. Обновите список и снова откройте подключение.');
  const refresh=dialog.getByRole('button',{name:'Обновить список',exact:true});
  await expect(refresh).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(importButton).toBeDisabled();

  await page.getByRole('button',{name:'Удалить подключение',exact:true}).click();
  await expect(dialog.getByRole('button',{name:'Отмена',exact:true})).toBeFocused();
  await capture(page,'remove-dialog');
  await dialog.getByRole('button',{name:'Удалить подключение',exact:true}).click();
  await expect(page.getByText('Нет подключений',{exact:true})).toBeVisible();
  for (const [provider,name,instructions] of [
    ['salesforce','Поддержка Salesforce','В Salesforce настройте исходящее сообщение для Case'],
    ['servicenow','Поддержка ServiceNow','Настройте POST с Content-Type: application/json'],
  ] as const) {
    const key='crm-webhook-key-'+randomUUID();
    const configured=await page.request.post(api+'/crm/connections',{headers,data:{
      name,provider,baseUrl:'https://crm-fixture:9443',actorId,typeId,credential:{kind:'token',token:'crm-screenshot-'+randomUUID()},
      importChanges:true,exportComments:false,statusMap:{},webhookSecret:key,
    }});
    expect(configured.status()).toBe(201);
    expect(await configured.text()).not.toContain(key);
    await page.reload();
    const row=page.locator('.crm-row').filter({hasText:name});
    await row.getByRole('button',{name:'Изменить подключение',exact:true}).click();
    await expect(dialog.getByLabel('Секрет подписи вебхука',{exact:true})).toHaveValue('');
    const guide=dialog.getByText(instructions,{exact:false});
    await expect(guide).toBeVisible();
    await capture(page,provider+'-webhook-format',async()=>{
      await guide.scrollIntoViewIfNeeded();
      await expect(guide).toBeInViewport();
    });
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  }
});
