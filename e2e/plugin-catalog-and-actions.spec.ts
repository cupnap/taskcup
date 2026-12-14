import {saveEvidenceScreenshot} from './screenshots';
import { crc32 } from 'node:zlib';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { type Page } from '@playwright/test';
import { expect, projectKey, signIn, test } from './fixtures';

test.use({trace:'off',locale:'ru-RU'});

// An uncompressed ZIP containing two files, independent of a host ZIP utility.
function pluginZip(files: Record<string,string>) {
  const entries: Buffer[]=[];
  const directory: Buffer[]=[];
  let offset=0;
  for (const [filename,value] of Object.entries(files)) {
    const name=Buffer.from(filename), contents=Buffer.from(value), checksum=crc32(contents);
    const entry=Buffer.alloc(30), central=Buffer.alloc(46);
    entry.writeUInt32LE(0x04034b50);
    entry.writeUInt16LE(20,4);
    entry.writeUInt32LE(checksum,14);
    entry.writeUInt32LE(contents.length,18);
    entry.writeUInt32LE(contents.length,22);
    entry.writeUInt16LE(name.length,26);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20,4);
    central.writeUInt16LE(20,6);
    central.writeUInt32LE(checksum,16);
    central.writeUInt32LE(contents.length,20);
    central.writeUInt32LE(contents.length,24);
    central.writeUInt16LE(name.length,28);
    central.writeUInt32LE(offset,42);
    entries.push(entry,name,contents);
    directory.push(central,name);
    offset+=entry.length+name.length+contents.length;
  }
  const footer=Buffer.alloc(22);
  footer.writeUInt32LE(0x06054b50);
  footer.writeUInt16LE(directory.length/2,8);
  footer.writeUInt16LE(directory.length/2,10);
  footer.writeUInt32LE(directory.reduce((length,buffer)=>length+buffer.length,0),12);
  footer.writeUInt32LE(offset,16);
  return Buffer.concat([...entries,...directory,footer]);
}

async function capture(page:Page,screen:string) {
  for (const width of [1440,390]) {
    await page.setViewportSize({width,height:width===390?844:960});
    for (const theme of ['light','dark'] as const) {
      await page.emulateMedia({colorScheme:theme,reducedMotion:'reduce'});
      await expect(page.locator('html')).toHaveAttribute('lang','ru');
      await page.evaluate(()=>document.fonts.ready);
      expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await saveEvidenceScreenshot(page, ''+screen+'-ru-'+width+'-'+theme+'.png', {animations:'disabled', fullPage:true});
    }
  }
  await page.setViewportSize({width:1440,height:960});
  await page.emulateMedia({colorScheme:'light'});
}

test('a bundled archive previews and installs with verified scopes, then rolls back from the catalog',async ({page,baseURL,administrator})=>{
  const headers=await signIn(page.request,administrator,baseURL!);
  expect((await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}})).status()).toBe(200);
  await page.goto('/admin/plugins');
  const key=projectKey('BP').toLowerCase();
  const row=page.getByTestId('plugin-row-'+key);
  const source='https://packages.warehouse.test/shipping.zip';
  const signingKey=generateKeyPairSync('ed25519').publicKey.export({format:'der',type:'spki'}).subarray(-32).toString('base64url');
  async function install(version:string) {
    const manifest={schemaVersion:1,kind:'static',key,version,name:'Сводка по складу',author:'Логистика',
      description:'Отгрузки из нескольких складов с разбивкой по дате.',scopes:['read'],events:[],modules:[]};
    await page.getByTestId('plugin-bundle').setInputFiles({name:'Сводка склада.zip',mimeType:'application/zip',
      buffer:pluginZip({'manifest.json':JSON.stringify(manifest),'index.html':'<h1>Отгрузки</h1>'})});
    await page.getByTestId('plugin-bundle-preview').click();
    await expect(page.getByText('Позволяет просматривать проекты и задачи в области установки.')).toBeVisible();
    await expect(page.getByTestId('plugin-checksum')).toHaveText(/[a-f0-9]{64}/);
    if (version==='1.0.0') {
      const environment=page.getByLabel('Среда развёртывания');
      await expect(environment).toHaveValue('production');
      await environment.selectOption('staging');
      await expect(page.getByText('Выберите проекты для этой среды.')).toBeVisible();
      await expect(page.getByTestId('plugin-consent')).toBeDisabled();
      await environment.selectOption('production');
      await page.getByText('Автообновления',{exact:true}).click();
      await expect(page.getByRole('checkbox',{name:'Проверять и устанавливать обновления'})).not.toBeChecked();
      await page.getByLabel('URL архива обновлений').fill(source);
      await page.getByLabel('Открытый ключ Ed25519').fill(signingKey);
      await capture(page,'archive-preview');
    }
    await page.getByTestId('plugin-consent').click();
    await expect(row.getByText(version,{exact:true})).toBeVisible();
    await expect(row.getByTestId('plugin-update')).toBeEnabled();
  }
  await page.getByTestId('plugin-install').click();
  await capture(page,'archive-install');
  await install('1.0.0');
  await row.getByTestId('plugin-update').click();
  await install('2.0.0');
  await row.getByTestId('plugin-rollback').click();
  await capture(page,'archive-rollback');
  await page.getByTestId('plugin-confirm-rollback').click();
  await expect(row.getByText('1.0.0',{exact:true})).toBeVisible();
  await row.getByRole('button',{name:'Автообновления',exact:true}).click();
  await expect(page.getByRole('checkbox',{name:'Проверять и устанавливать обновления'})).not.toBeChecked();
  const savedSource=page.getByLabel('URL архива обновлений');
  await expect(savedSource).toHaveValue(source);
  await expect(savedSource).toHaveAttribute('readonly','');
  await capture(page,'archive-auto-updates');
});

test('a requested app is visible in the user catalog and the administrator records a decision',async ({page,baseURL,administrator})=>{
  const headers=await signIn(page.request,administrator,baseURL!);
  expect((await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}})).status()).toBe(200);
  await page.goto('/plugins');
  await expect(page.getByRole('heading',{name:'Приложения',exact:true})).toBeVisible();
  await capture(page,'apps');
  const name='Отчёты склада '+projectKey('RQ');
  await page.getByRole('button',{name:'Запросить приложение',exact:true}).press('Enter');
  await expect(page.getByLabel('Название приложения')).toBeFocused();
  await page.getByLabel('Название приложения').fill(name);
  await page.getByLabel('Зачем оно вам нужно').fill('Нужны отчёты о просроченных отгрузках.\nСейчас сверяем их вручную.');
  await capture(page,'app-request');
  await page.getByRole('button',{name:'Отправить запрос'}).click();
  await expect(page.getByRole('article').filter({hasText:name}).getByText('На рассмотрении')).toBeVisible();
  await page.goto('/admin/plugins');
  await page.getByRole('button',{name:'Запросы приложений',exact:true}).click();
  const request=page.getByRole('article').filter({hasText:name});
  await expect(request).toBeVisible();
  await capture(page,'app-requests-review');
  await request.getByRole('button',{name:'Одобрить'}).click();
  await expect(request.getByText('Одобрено')).toBeVisible();
  await page.goto('/plugins');
  await expect(page.getByRole('article').filter({hasText:name}).getByText('Одобрено')).toBeVisible();
});

test('issue and app slots render declarative plugin UI and scoped rules update the issue form',async ({page,baseURL,administrator})=>{
  test.setTimeout(150_000);
  const headers=await signIn(page.request,administrator,baseURL!);
  expect((await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}})).status()).toBe(200);
  const created=await page.request.post('/api/projects',{headers,data:{key:projectKey('UV'),name:'Автоматизация отгрузок'}});
  expect(created.status()).toBe(201);
  const project=await created.json() as {id:string;key:string};
  async function createScreenResource(kind:string,data:unknown) {
    const result=await page.request.post('/api/admin/screens/'+kind,{headers,data});
    expect(result.status(),await result.text()).toBe(201);
    return await result.json() as {id:string};
  }
  const screenName='Планирование отгрузки '+project.key;
  const screen=await createScreenResource('screens',{
    name:screenName,description:'Планирование и регистрация поставок',
    tabs:[{id:randomUUID(),name:'Данные поставки',fields:['title','priorityId','dueDate']}],required:['title'],
  });
  const operations=await createScreenResource('screen-schemes',{
    name:screenName,description:'Операции с поставками',
    defaultScreenId:screen.id,createScreenId:screen.id,editScreenId:screen.id,
  });
  const scheme=await createScreenResource('type-screen-schemes',{
    name:screenName,description:'Экраны типов задач проекта',defaultSchemeId:operations.id,mappings:[],
  });
  const assigned=await page.request.put('/api/projects/'+project.id+'/screens/scheme',{
    headers,data:{schemeId:scheme.id,version:0},
  });
  expect(assigned.status(),await assigned.text()).toBe(200);
  const createdIssue=await page.request.post('/api/projects/'+project.id+'/issues',{headers,data:{title:'Подготовить отгрузку'}});
  expect(createdIssue.status()).toBe(201);
  const issue=await createdIssue.json() as {id:string;key:string;priorityId:string};
  const key=projectKey('UI').toLowerCase();
  const slots=[
    ['issue.glance','Сводка склада','Сводка по заказу'],
    ['issue.activity','Отслеживание партии','Партия готова к отгрузке'],
    ['issue.fullscreen','Сборка заказа','Подготовка товаров к отгрузке'],
    ['global.page','Маршруты доставки','План доставки на неделю'],
  ];
  const manifest={schemaVersion:1,kind:'static',key,version:'1.0.0',name:'Логистика',author:'Отдел доставки',
    description:'Отслеживание поставок из склада в магазины.',scopes:[],events:[],modules:slots.map(([slot,title,content],index)=>({
      slot,key:'module-'+index,title:{ru:title,en:'Shipping information'},ui:[{kind:'text',text:{ru:content,en:'Delivery plan'}}],
    })),
    uiModifications:[
      {key:'shipping-title',projectId:project.id,views:['create','edit'],field:'title',label:{ru:'Название поставки',en:'Shipment name'}},
      {key:'hide-due-date',projectId:project.id,views:['create','edit'],field:'dueDate',hidden:true,
        when:{field:'priorityId',value:issue.priorityId}},
    ],
  };
  const upload=await page.request.post('/api/admin/plugins/archives',{headers,multipart:{
    file:{name:'Склад.zip',mimeType:'application/zip',buffer:pluginZip({'manifest.json':JSON.stringify(manifest)})},
  }});
  expect(upload.status()).toBe(201);
  const {archiveId,sha256}=await upload.json() as {archiveId:string;sha256:string};
  const installed=await page.request.post('/api/admin/plugins',{headers,data:{manifest,archiveId,sha256,consent:true,projectId:project.id}});
  expect(installed.status()).toBe(202);
  const {id}=await installed.json() as {id:string};
  await expect.poll(async()=>{
    const state=await page.request.get('/api/admin/plugins/operations/'+id);
    return ((await state.json()) as {status:string}).status;
  }).toBe('done');

  await page.goto('/browse/'+issue.key);
  await page.getByText('Сводка склада',{exact:true}).click();
  await expect(page.getByText('Сводка по заказу',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Отслеживание партии',exact:true}).click();
  await expect(page.getByText('Партия готова к отгрузке',{exact:true})).toBeVisible();
  await expect(page.locator('.plugin-ui-kit iframe')).toHaveCount(0);
  await capture(page,'issue-plugin-slots');
  await page.getByRole('link',{name:'Сборка заказа',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Сборка заказа',exact:true})).toHaveCount(1);
  await expect(page.getByText('Подготовка товаров к отгрузке',{exact:true})).toBeVisible();
  await capture(page,'issue-plugin-fullscreen');
  await page.getByRole('link',{name:'Назад',exact:true}).click();
  await expect(page).toHaveURL('/browse/'+issue.key);
  const editButton=page.getByRole('button',{name:'Редактировать задачу',exact:true});
  await expect(editButton).toBeVisible();
  await editButton.press('Enter');
  const edit=page.getByRole('dialog',{name:'Редактировать задачу'});
  await expect(edit.getByLabel('Название поставки')).toBeVisible();
  const editDueDate=edit.getByLabel('Срок',{exact:true});
  const editPriority=edit.getByLabel('Приоритет',{exact:true});
  await expect(editDueDate).toBeHidden();
  await expect(editDueDate).toBeDisabled();
  const priorities=await editPriority.locator('option').evaluateAll(list=>list.map(option=>(option as HTMLOptionElement).value));
  const alternate=priorities.find(value=>value!==issue.priorityId);
  expect(alternate).toBeDefined();
  await editPriority.selectOption(alternate!);
  await expect(editDueDate).toBeVisible();
  await capture(page,'issue-plugin-edit');
  await page.keyboard.press('Escape');
  await expect(edit).toHaveCount(0);

  await page.goto('/projects/'+project.id+'/issues');
  await page.getByRole('banner').getByRole('button',{name:'Создать задачу',exact:true}).press('Enter');
  const create=page.getByRole('dialog',{name:'Создать задачу'});
  await expect(create.getByLabel('Название поставки')).toBeVisible();
  await expect(create.getByLabel('Срок',{exact:true})).toBeHidden();
  const priority=create.getByLabel('Приоритет',{exact:true});
  await expect(priority).toHaveValue(issue.priorityId);
  await priority.selectOption(alternate!);
  const dueDate=create.getByLabel('Срок',{exact:true});
  await expect(dueDate).toBeVisible();
  await capture(page,'issue-plugin-create');
  await dueDate.fill('нет даты');
  await priority.selectOption(issue.priorityId);
  await expect(dueDate).toBeHidden();
  await expect(dueDate).toBeDisabled();
  await create.getByLabel('Название поставки').fill('Собрать резервную отгрузку');
  await create.getByRole('button',{name:'Создать задачу',exact:true}).click();
  await expect(page).toHaveURL(/\/browse\//);
  await expect(page.getByRole('heading',{name:'Собрать резервную отгрузку'})).toBeVisible();
  await page.goto('/plugins');
  await page.getByRole('navigation',{name:'Страницы приложений'})
    .getByRole('link',{name:'Маршруты доставки',exact:true}).click();
  await expect(page).toHaveURL(/\/plugins\/pages\/[a-f0-9-]+\/module-3$/);
  await expect(page.getByRole('heading',{name:'Маршруты доставки',exact:true})).toHaveCount(1);
  await expect(page.getByText('План доставки на неделю',{exact:true})).toBeVisible();
  await capture(page,'global-plugin-page');
});

test('interactive app page loads its table and submits a form from the keyboard',async ({page,baseURL,administrator})=>{
  const headers=await signIn(page.request,administrator,baseURL!);
  expect((await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}})).status()).toBe(200);
  const installationId=randomUUID();
  const text=(ru:string,en:string)=>({ru,en});
  const key='inventory';
  const version='1.0.0';
  const title=text('Приёмка груза','Receiving shipment');
  const action='accept';
  const ui=[
    {kind:'heading',text:text('Статус партии','Shipment status'),dataKey:'status'},
    {kind:'table',key:'items',caption:text('Места в партии','Shipment packages'),columns:[
      {key:'city',label:text('Город','City')},{key:'amount',label:text('Места','Packages')},
    ]},
    {kind:'form',key:'approval',action,submit:text('Принять груз','Accept shipment'),
      inputs:[{key:'comment',kind:'textarea',label:text('Состояние пломб','Seal condition'),required:true}]},
  ];
  await page.route(/\/api\/plugins\/modules\?.*slot=global\.page/,route=>route.fulfill({json:{
    items:[{key,installationId,version,pluginKey:'receiving-fixture',title,ui,uiHasData:true,bridgeGrant:'',url:'/inventory',slot:'global.page'}],
    nextCursor:null,
  }}));
  const calls:unknown[]=[];
  await page.route('**/api/plugins/ui/'+installationId+'/'+key,route=>{
    const body=route.request().postDataJSON() as {kind:string};
    calls.push(body);
    return route.fulfill({json:{values:{status:body.kind==='action'?'Опись подтверждена':'Ожидает приёмки'},
      tables:{items:[{city:'Севилья',amount:18}]}}});
  });
  await page.goto('/plugins');
  await page.getByRole('navigation',{name:'Страницы приложений'}).getByRole('link',{name:title.ru}).press('Enter');
  await expect(page.getByRole('heading',{name:'Ожидает приёмки'})).toBeVisible();
  await expect(page.getByRole('table',{name:'Места в партии'}).getByRole('cell',{name:'Севилья'})).toBeVisible();
  const comment=page.getByRole('textbox',{name:'Состояние пломб'});
  await comment.fill('Целые пломбы, 18 мест');
  await comment.press('Tab');
  const submit=page.getByRole('button',{name:'Принять груз'});
  await expect(submit).toBeFocused();
  await submit.press('Space');
  await expect(page.getByRole('heading',{name:'Опись подтверждена'})).toBeVisible();
  await expect(page.getByRole('status').filter({hasText:'Действие выполнено.'})).toBeVisible();
  expect(calls.at(-1)).toEqual({kind:'action',action,version,context:{slot:'global.page'},values:{comment:'Целые пломбы, 18 мест'}});
  await capture(page,'plugin-ui-interactive');
});
