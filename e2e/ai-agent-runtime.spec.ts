import type {APIResponse} from '@playwright/test';
import type {AgentProfile,AgentSession,AiSettings,Issue,Project,Page} from '../packages/shared/src';
import {expect,projectKey,signIn,test,uniqueTag} from './fixtures';
import {captureScreen} from './screen-audit';

const answer='Согласованный черновик. Проверьте детали перед сохранением.';
const settings='/api/admin/ai';

async function value<T>(request:Promise<APIResponse>,status:number) {
  const response=await request;
  expect(response.status(),await response.text()).toBe(status);
  return response.json() as Promise<T>;
}

test('Studio enables the built-in executor and agent assignee and mention actions answer on the issue',{tag: '@fixture:ai-fixture'}, async({page,administrator,baseURL})=>{
  test.setTimeout(90_000);
  const headers=await signIn(page.request,administrator,baseURL!);
  await value(page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}}),200);
  const previous=await value<AiSettings>(page.request.get(settings),200);
  const provider='http://ai-fixture:8058/browser-agent-'+uniqueTag()+'/v1';
  const configured=await value<AiSettings>(page.request.put(settings,{headers,data:{
    version:previous.version,enabled:true,features:['agent'],provider:'openai',endpoint:provider,model:'taskcup-demo',
    embeddingModel:null,monthlyUserCredits:10,monthlySiteCredits:20,
  }}),200);
  try {
    const project=await value<Project>(page.request.post('/api/projects',{headers,data:{
      key:projectKey('ARN'),name:'Приёмка грузов в выходные',
    }}),201);
    const base='/projects/'+project.id;
    await page.goto(base+'/settings/agents');
    await page.getByRole('button',{name:'Создать агента'}).press('Enter');
    const dialog=page.getByRole('dialog',{name:'Создать агента'});
    const name='Диспетчер склада';
    await expect(dialog.getByLabel('Название агента')).toBeFocused();
    await dialog.getByLabel('Название агента').fill(name);
    await dialog.getByLabel('Описание').fill('Уточняет порядок приёмки.');
    await dialog.getByLabel('Инструкции', {exact: true}).fill('Подготовь краткий ответ на основе описания задачи.');
    await dialog.getByLabel('Исполнение').selectOption('builtIn');
    await captureScreen(page,'ai-agent-runtime','studio-execution');
    await dialog.getByRole('button',{name:'Сохранить'}).press('Enter');
    await expect(page.getByRole('heading',{name,exact:true})).toBeVisible();
    const {items:[agent]}=await value<Page<AgentProfile>>(page.request.get('/api'+base+'/agents'),200);
    expect(agent?.execution).toBe('builtIn');
    await value(page.request.post('/api'+base+'/members',{headers,data:{userId:agent!.accountId,role:'member'}}),201);
    const issue=await value<Issue>(page.request.post('/api'+base+'/issues',{headers,data:{
      title:'Проверить время закрытия склада',description:'Курьер приедет после 17:00.',
    }}),201);
    await page.goto('/browse/'+issue.key);
    await page.getByRole('button',{name:'Изменить поле «Исполнитель»'}).press('Enter');
    const assignee=page.getByRole('combobox',{name:'Исполнитель',exact:true});
    await assignee.selectOption(agent!.accountId);
    await assignee.locator('xpath=ancestor::form').getByRole('button',{name:'Сохранить',exact:true}).click();
    await expect(page.getByText(answer,{exact:true})).toHaveCount(1,{timeout:15_000});
    await page.getByRole('button',{name:'Добавьте комментарий…'}).click();
    const editor=page.getByRole('textbox',{name:'Добавить комментарий',exact:true});
    await editor.pressSequentially('@'+name,{delay:10});
    const option=page.getByRole('listbox',{name:'Упомянуть коллегу или команду'}).getByRole('option',{name,exact:true});
    await expect(option).toHaveAttribute('aria-selected','true');
    await captureScreen(page,'ai-agent-runtime','mention');
    await editor.press('Enter');
    await editor.pressSequentially(' уточни время закрытия.',{delay:10});
    await page.getByRole('button',{name:'Отправить',exact:true}).click();
    await expect(page.getByText(answer,{exact:true})).toHaveCount(2,{timeout:15_000});
    await captureScreen(page,'ai-agent-runtime','issue-response');
  } finally {
    const {keyConfigured:_key,embeddingKeyConfigured:_embedding,...restore}=previous;
    await value(page.request.put(settings,{headers,data:{...restore,version:configured.version}}),200);
  }
});

for (const locale of ['ru','en'] as const) test('Studio confirms agent deletion and keeps the session ('+locale+')',{tag: '@fixture:ai-fixture'}, async ({page,administrator,baseURL})=>{
  const localized=(ru:string,en:string)=>locale==='ru'?ru:en;
  const headers=await signIn(page.request,administrator,baseURL!);
  await value(page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:locale,theme:'system'}}),200);
  const project=await value<Project>(page.request.post('/api/projects',{headers,data:{
    key:projectKey('DEL'),name:localized('Приёмка грузов','Freight intake'),
  }}),201);
  const base='/projects/'+project.id;
  const name=localized('Диспетчер склада','Warehouse dispatcher');
  const agent=await value<AgentProfile>(page.request.post('/api'+base+'/agents',{headers,data:{
    name,description:'',instructions:localized('Сверь накладную.','Check the manifest.'),enabled:true,execution:'external',
  }}),201);
  await value(page.request.post('/api'+base+'/members',{headers,data:{userId:agent.accountId,role:'member'}}),201);
  const issue=await value<Issue>(page.request.post('/api'+base+'/issues',{headers,data:{
    title:localized('Проверить разгрузку','Check the unloading schedule'),
  }}),201);
  const session=await value<{id:string}>(page.request.post('/api'+base+'/agents/'+agent.id+'/sessions',{headers,data:{
    issueId:issue.id,prompt:localized('Проверь журнал.','Review the log.'),
  }}),201);
  await page.goto(base+'/settings/agents');
  const remove=page.getByRole('button',{name:localized('Удалить агента «'+name+'»','Delete agent “'+name+'”')});
  await remove.press('Enter');
  const dialog=page.getByRole('dialog',{name:localized('Удалить агента','Delete agent')});
  const cancel=dialog.getByRole('button',{name:localized('Отмена','Cancel')});
  await expect(cancel).toBeFocused();
  await captureScreen(page,'review-agent-studio','delete',undefined,undefined,locale);
  await cancel.press('Enter');
  await expect(dialog).toBeHidden();
  await expect(remove).toBeFocused();
  await remove.press('Enter');
  await dialog.getByRole('button',{name:localized('Удалить','Delete'),exact:true}).press('Enter');
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('heading',{name,exact:true})).toHaveCount(0);
  await expect(page.getByRole('button',{name:localized('Создать агента','Create agent')})).toBeFocused();
  await page.goto('/your-work/agent-sessions/'+session.id);
  await expect(page.getByText(localized('Проверь журнал.','Review the log.'),{exact:true})).toBeVisible();
});

for (const locale of ['ru','en'] as const) test('Credit exhaustion is visible on the issue and in Your work ('+locale+')',{tag: '@fixture:ai-fixture'}, async ({page,administrator,baseURL})=>{
  const localized=(ru:string,en:string)=>locale==='ru'?ru:en;
  const headers=await signIn(page.request,administrator,baseURL!);
  await value(page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:locale,theme:'system'}}),200);
  const previous=await value<AiSettings>(page.request.get(settings),200);
  const configured=await value<AiSettings>(page.request.put(settings,{headers,data:{
    version:previous.version,enabled:true,features:['agent'],provider:'openai',
    endpoint:'http://ai-fixture:8058/browser-agent-'+uniqueTag()+'/v1',model:'taskcup-demo',
    embeddingModel:null,monthlyUserCredits:1,monthlySiteCredits:1000,
  }}),200);
  const work='/your-work/agent-sessions';
  try {
    const project=await value<Project>(page.request.post('/api/projects',{headers,data:{
      key:projectKey('LIM'),name:localized('Учёт поставок','Delivery tracking'),
    }}),201);
    const name=localized('Диспетчер поставок','Delivery dispatcher');
    const agent=await value<AgentProfile>(page.request.post('/api/projects/'+project.id+'/agents',{headers,data:{
      name,description:'',instructions:localized('Проверь порядок приёмки.','Check the intake procedure.'),
      enabled:true,execution:'builtIn',
    }}),201);
    await value(page.request.post('/api/projects/'+project.id+'/members',{headers,data:{userId:agent.accountId,role:'member'}}),201);
    const issue=await value<Issue>(page.request.post('/api/projects/'+project.id+'/issues',{headers,data:{
      title:localized('Проверить расхождения в накладных','Check discrepancies in the manifests'),
    }}),201);
    const initial=await value<AgentSession>(page.request.post('/api/projects/'+project.id+'/agents/'+agent.id+'/sessions',{headers,data:{
      issueId:issue.id,prompt:localized('Сверь журнал.','Check the log.'),
    }}),201);
    await expect.poll(async()=> (await value<AgentSession>(page.request.get('/api/ai/agent-sessions/'+initial.id),200)).state)
      .toBe('succeeded');
    await page.goto('/browse/'+issue.key);
    const disclosure=page.locator('.agent-issue-sessions summary');
    await expect(disclosure.getByText(localized('Завершена','Completed'),{exact:true})).toBeVisible();
    await value(page.request.patch('/api/issues/'+issue.key,{headers,data:{assigneeId:agent.accountId}}),200);
    const quota=localized('Месячный лимит запросов исчерпан.','The monthly request limit has been reached.');
    await expect(disclosure.getByText(quota,{exact:true})).toBeVisible();
    await captureScreen(page,'review-agent-sessions','issue-error',undefined,undefined,locale);
    await page.goto(work);
    const failed=page.getByRole('listitem').filter({hasText:quota});
    await expect(failed).toHaveCount(1);
    await captureScreen(page,'review-agent-sessions','work-error',undefined,undefined,locale);
    await failed.getByRole('link',{name:issue.title,exact:true}).press('Enter');
    await expect(page.getByRole('alert')).toHaveText(quota);
    await captureScreen(page,'review-agent-sessions','session-error',undefined,undefined,locale);
  } finally {
    const {keyConfigured:_key,embeddingKeyConfigured:_embedding,...restore}=previous;
    await value(page.request.put(settings,{headers,data:{...restore,version:configured.version}}),200);
  }
});
