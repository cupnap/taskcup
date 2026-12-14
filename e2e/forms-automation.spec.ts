import {randomUUID} from 'node:crypto';
import {expect,projectKey,signIn,test} from './fixtures';
import {captureScreen} from './screen-audit';

test.use({locale:'ru-RU',actionTimeout:10_000});

test('настраивает запуск по отправке конкретной формы и действия с формами',async({administrator,page,baseURL})=>{
  test.setTimeout(180_000);
  const headers=await signIn(page.request,administrator,baseURL!);
  const profile=await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}});
  expect(profile.status(),await profile.text()).toBe(200);
  const created=await page.request.post('/api/projects',{headers,data:{key:projectKey('FAUT'),name:'Диспетчерский пункт'}});
  expect(created.status(),await created.text()).toBe(201);
  const {id}=await created.json() as {id:string};
  const base='/api/projects/'+id;
  const options=await page.request.get(base+'/issue-options');
  const {types}=await options.json() as {types:{id:string;subtask:boolean}[]};
  const template=await page.request.post(base+'/forms',{headers,data:{
    name:'Контроль пломбы',typeId:types.find(type=>!type.subtask)!.id,
    fields:[{id:randomUUID(),label:'Проверка перед отгрузкой',kind:'text',required:true,mapping:'title'}],
  }});
  expect(template.status(),await template.text()).toBe(201);
  const {id:templateId,fields}=await template.json() as {id:string;fields:{id:string}[]};

  await page.goto('/projects/'+id+'/settings/automation');
  await page.getByRole('button',{name:'Создать правило'}).press('Enter');
  const name=page.getByLabel('Название правила');
  await expect(name).toBeFocused();
  await name.fill('Контролировать отправку формы');
  await page.getByLabel('Задача создана',{exact:true}).uncheck();
  await page.getByLabel('Форма отправлена',{exact:true}).check();
  await page.getByLabel('Контроль пломбы',{exact:true}).check();
  const first=page.getByRole('group',{name:'Шаг 1',exact:true});
  await first.getByLabel('Тип шага').selectOption('forms.attach');
  await first.getByLabel('Шаблон формы').selectOption(templateId);
  await first.getByText('Заполнить поля формы',{exact:true}).click();
  await first.getByRole('textbox',{name:'Проверка перед отгрузкой'}).fill('Пломба установлена');
  await page.getByRole('button',{name:'Добавить шаг',exact:true}).click();
  const second=page.getByRole('group',{name:'Шаг 2',exact:true});
  await second.getByLabel('Тип шага').selectOption('forms.status');
  await second.getByLabel('Указать экземпляр формы по идентификатору').check();
  await expect(second.getByLabel('Идентификатор экземпляра формы')).toHaveValue('{{form.id}}');
  await second.getByLabel('Статус формы',{exact:true}).selectOption('locked');
  for (const result of Object.values(await captureScreen(page,'forms','automation',undefined,()=>page.evaluate(()=>window.scrollTo(0,0))))) {
    expect(result.truncated).toEqual([]);
    expect(result.nativeControls).toEqual([]);
  }
  const saved=page.waitForResponse(request=>request.url().endsWith('/automation/rules') && request.request().method()==='POST');
  await page.getByRole('button',{name:'Сохранить правило'}).click();
  const rule=await saved;
  expect(rule.status(),await rule.text()).toBe(201);
  const data=await rule.json() as {trigger:unknown;steps:unknown[]};
  expect(data.trigger).toMatchObject({events:['forms.submitted'],formTemplateIds:[templateId]});
  expect(data.steps).toMatchObject([
    {kind:'extension',name:'forms.attach',config:{templateId,answers:JSON.stringify({[fields[0]!.id]:'Пломба установлена'})}},
    {kind:'extension',name:'forms.status',config:{formId:'{{form.id}}',status:'locked'}},
  ]);
});
