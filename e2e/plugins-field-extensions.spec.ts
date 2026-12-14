import {saveEvidenceScreenshot} from './screenshots';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {Page} from '@playwright/test';
import {expect,projectKey,signIn,test} from './fixtures';

test.use({trace:'off',locale:'ru-RU'});

async function capture(page:Page,screen:string) {
  for (const width of [1440,390]) {
    await page.setViewportSize({width,height:width===390 ? 844 : 960});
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

test('an installed app field type can be selected with the keyboard and shown on an issue',async({page,baseURL,administrator})=>{
  const headers=await signIn(page.request,administrator,baseURL!);
  expect((await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}})).status()).toBe(200);
  const setup=await page.request.post('/api/projects',{headers,data:{key:projectKey('PF'),name:'Тара и комплектующие'}});
  expect(setup.status()).toBe(201);
  const project=await setup.json() as {id:string};
  const key=projectKey('AF').toLowerCase();
  const option=(value:number,ru:string,en:string)=>({value,label:{ru,en}});
  const choices=[option(130,'130 ящиков','130 crates'),option(180,'180 ящиков','180 crates')];
  const type={key:'crate-count',title:{en:'Crate count',ru:'Количество ящиков'},kind:'number',
    validation:{min:1,max:4000},
    view:[{kind:'badge',tone:'live',text:{ru:'Тара не указана',en:'No crates specified'},dataKey:'value'}],
    edit:{label:{ru:'Ящики в партии',en:'Crates in shipment'},description:{ru:'Сверьте с описью.',en:'Check against the inventory.'},options:choices},
  };
  const manifest={schemaVersion:1,kind:'static',key,version:'1.0.0',name:'Сводка тары',author:'Логистика',description:'',
    scopes:['read'],events:[],modules:[],fieldTypes:[type]};
  const bundle=await readFile(join(process.cwd(),'examples/plugins/issue-panel/panel.zip'));
  async function deploy(next:unknown,expectedVersion?:string) {
    const upload=await page.request.post('/api/admin/plugins/archives',{headers,multipart:{
      file:{name:'Панель склада.zip',mimeType:'application/zip',buffer:bundle},
    }});
    expect(upload.status()).toBe(201);
    const {archiveId}=await upload.json() as {archiveId:string};
    const installation=await page.request.post('/api/admin/plugins',{headers,data:{
      manifest:next,archiveId,projectId:project.id,consent:true,expectedVersion,
    }});
    expect(installation.status()).toBe(202);
    const operation=await installation.json() as {id:string};
    await expect.poll(async()=>{
      const result=await page.request.get('/api/admin/plugins/operations/'+operation.id);
      return (await result.json() as {status:string}).status;
    }).toBe('done');
  }
  await deploy(manifest);

  const projectPage='/projects/'+project.id;
  await page.goto(projectPage+'/settings/custom-fields');
  await page.getByRole('button',{name:'Создать поле'}).click();
  await page.getByLabel('Название поля').fill('Ящиков в отправлении');
  const picker=page.getByLabel('Тип значения');
  await expect(picker.locator('option',{hasText:'Количество ящиков'})).toHaveCount(1);
  await picker.focus();
  await picker.press('End');
  await expect(picker).toHaveValue(key+'/'+type.key);
  await capture(page,'app-field-editor');
  const saved=page.waitForResponse(response=>response.url().endsWith('/custom-fields') && response.request().method()==='POST');
  await page.getByRole('button',{name:'Сохранить',exact:true}).click();
  const field=await saved;
  expect(field.status()).toBe(201);
  const {id}=await field.json() as {id:string};
  const issue=await page.request.post('/api'+projectPage+'/issues',{headers,data:{
    title:'Подготовить ящики к отправке',extensions:{customFields:{[id]:130}},
  }});
  expect(issue.status()).toBe(201);
  const card=await issue.json() as {key:string};
  await page.goto('/browse/'+card.key);
  const fields=page.getByLabel('Поля задачи',{exact:true});
  await expect(fields.getByText('Ящиков в отправлении',{exact:true})).toBeVisible();
  const number=fields.getByText('130',{exact:true});
  await expect(number).toBeVisible();
  await expect(number).toHaveClass(/badge/);
  await capture(page,'app-field-value');

  const customRow=fields.locator('.cf-detail').filter({hasText:'Ящиков в отправлении'});
  await customRow.getByRole('button',{name:'Изменить поле «Ящиков в отправлении»'}).press('Enter');
  const chooser=customRow.getByLabel('Ящики в партии',{exact:true});
  await expect(chooser).toBeFocused();
  await chooser.selectOption('180');
  await customRow.getByRole('button',{name:'Сохранить',exact:true}).click();
  await expect(customRow.getByText('180',{exact:true})).toBeVisible();

  const trigger='Требуется транспортная опись';
  await deploy({...manifest,version:'1.0.1',uiModifications:[{
    key:'inventory-crate-count',views:['create'],field:id,when:{field:'title',value:trigger},
    label:{ru:'Ящики по описи',en:'Inventory crate count'},setValue:180,required:true,readOnly:true,options:[choices[1]],
  }]},'1.0.0');
  await page.goto(projectPage+'/issues');
  await page.getByRole('banner').getByRole('button',{name:'Создать задачу',exact:true}).press('Enter');
  const create=page.getByRole('dialog',{name:'Создать задачу'});
  const original=create.getByLabel('Ящики в партии',{exact:true});
  await expect(original).toBeVisible();
  await create.locator('input[name=title]').fill(trigger);
  const revised=create.getByLabel('Ящики по описи',{exact:true});
  await expect(revised).toHaveValue('180');
  await expect(revised).toBeDisabled();
  await expect(revised).toHaveAttribute('required','');
  await expect(revised.locator('option[value="130"]')).toHaveCount(0);
  await capture(page,'app-field-modification');
  await create.getByRole('button',{name:'Создать задачу',exact:true}).click();
  await expect(page.getByRole('heading',{name:trigger,exact:true})).toBeVisible();
  await expect(page.getByLabel('Поля задачи',{exact:true}).getByText('180',{exact:true})).toBeVisible();
  expect((await page.request.delete('/api/admin/plugins/'+key,{headers,data:{confirm:true}})).status()).toBe(202);
});
