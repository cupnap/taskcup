import type {APIResponse} from '@playwright/test';
import type {AiSettings,Issue,Project} from '../packages/shared/src';
import {expect,projectKey,signIn,test,uniqueTag} from './fixtures';
import {captureScreen} from './screen-audit';

async function body<T>(request:Promise<APIResponse>,status=200) {
  const response=await request;
  expect(response.status(),await response.text()).toBe(status);
  return response.json() as Promise<T>;
}

for (const locale of ['ru','en'] as const) test('AI chat confirms a proposal and restores private history ('+locale+')',{tag: '@fixture:ai-fixture'}, async ({page,baseURL,administrator})=>{
  const localized=(ru:string,en:string)=>locale==='ru'?ru:en;
  const headers=await signIn(page.request,administrator,baseURL!);
  await expect(await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:locale,theme:'system'}})).toBeOK();
  const settings='/api/admin/ai';
  const old=await body<AiSettings>(page.request.get(settings));
  const {keyConfigured:_key,embeddingKeyConfigured:_embedding,...previous}=old;
  const configured=await body<AiSettings>(page.request.put(settings,{headers,data:{
    ...previous,enabled:true,features:['chat'],provider:'openai',
    endpoint:'http://ai-fixture:8058/chat-edit-browser-'+uniqueTag()+'/v1',model:'taskcup-demo',embeddingModel:null,
  }}));
  const project=await body<Project>(page.request.post('/api/projects',{headers,data:{
    key:projectKey('CHAT'),name:'Приёмка груза с северной ветки',
  }}),201);
  const issue=await body<Issue>(page.request.post('/api/projects/'+project.id+'/issues',{headers,data:{
    title:'Сверить ведомость разгрузки',description:'Время выгрузки подтвердит диспетчер.',
  }}),201);

  try {
    const errors:string[]=[];
    page.on('response',res=>{
      const url=new URL(res.url());
      if (url.pathname.startsWith('/api/ai/chat') && (res.status()>=400 || url.searchParams.getAll('limit').length>1))
        errors.push(res.request().method()+' '+res.url()+' '+res.status());
    });
    await page.goto('/browse/'+issue.key);
    const launch=page.getByRole('button',{name:localized('Открыть ИИ-чат','Open AI chat')});
    await launch.press('Enter');
    const dialog=page.getByRole('dialog',{name:localized('ИИ-чат','AI chat')});
    const input=dialog.getByRole('textbox',{name:localized('Ваш вопрос','Your question')});
    await expect(input).toBeFocused();
    await captureScreen(page,'review-chat','empty',undefined,undefined,locale);
    await input.fill('Уточни название задачи '+issue.key);
    await dialog.getByRole('button',{name:localized('Отправить','Send')}).press('Enter');
    const confirm=dialog.getByRole('button',{name:localized('Подтвердить и выполнить','Confirm and run')});
    await expect(confirm).toBeVisible();
    await dialog.getByText(/(?:Источники|Sources) \(\d+\)/).click();
    await expect(dialog.getByRole('link',{name:issue.title,exact:true})).toHaveAttribute('href','/browse/'+issue.key);
    const read=()=>body<Issue>(page.request.get('/api/issues/'+issue.key));
    expect((await read()).title).toBe(issue.title);
    await captureScreen(page,'review-chat','proposal',undefined,async()=>{
      await expect(dialog.getByRole('alert')).toHaveCount(0);
      expect(errors).toEqual([]);
    },locale);
    await confirm.press('Enter');
    const done=dialog.getByText(localized('Действие выполнено.','Action completed.'));
    await expect(done).toBeVisible();
    expect((await read()).title).toBe('Сверить накладные разгрузки');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(launch).toBeFocused();

    await page.reload();
    await launch.press('Enter');
    await dialog.getByRole('button',{name:localized('История чата','Chat history')}).press('Enter');
    const history=dialog.getByRole('button',{name:new RegExp('Уточни название задачи '+issue.key)});
    await expect(history).toBeVisible();
    await captureScreen(page,'review-chat','history',undefined,undefined,locale);
    await history.press('Enter');
    await expect(done).toBeVisible();
    expect(errors).toEqual([]);
  } finally {
    await body(page.request.put(settings,{headers,data:{...previous,version:configured.version}}));
  }
});
