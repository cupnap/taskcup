import {saveEvidenceScreenshot} from './screenshots';
import {randomUUID} from 'node:crypto';
import {lookup} from 'node:dns/promises';
import {createServer} from 'node:http';
import {hostname} from 'node:os';
import {join} from 'node:path';
import type {APIResponse} from '@playwright/test';
import {expect,projectKey,signInOwner,test,uniqueEmail} from './fixtures';
import {captureScreen} from './screen-audit';

async function json<T>(response:APIResponse,status:number):Promise<T> {
  const body=await response.text();
  expect(response.status(),body).toBe(status);
  return JSON.parse(body) as T;
}

async function localSite(host:string) {
  let html='';
  const server=createServer((_request,response)=>{
    response.writeHead(200,{'content-type':'text/html; charset=utf-8'}).end(html);
  });
  await new Promise<void>((resolve,reject)=>{
    server.once('error',reject);
    server.listen(0,host,resolve);
  });
  const address=server.address();
  if (!address || typeof address==='string') throw Error('Missing browser fixture address');
  return {
    origin:'http://'+host+':'+address.port,
    content:(markup:string)=>{html=markup;},
    close:()=>new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve())),
  };
}

test.use({locale:'ru-RU'});

test('collector script, custom trigger and inline form run on allowed sites with a private receipt',async ({page,browser,baseURL})=>{
  test.setTimeout(240_000);
  const taskcup=baseURL!;
  const request=page.request;
  const headers=await signInOwner(request,taskcup);
  const original=await json<{version:number;anonymous:boolean}>(await request.get('/api/admin/policies'),200);
  const profile=await json<{id:string;name:string;language:string;theme:string}>(await request.get('/api/profile'),200);
  const guest=await browser.newContext({locale:'ru-RU'});
  const english=await browser.newContext({locale:'en-US'});
  const {address}=await lookup(hostname(),{family:4});
  const allowed=await localSite(address);
  const denied=await localSite(address);
  try {
    await json(await request.put('/api/admin/policies',{headers,data:{...original,anonymous:true}}),200);
    const project=await json<{id:string}>(await request.post('/api/projects',{
      headers,data:{key:projectKey('WID'),name:'Отзывы о терминалах'},
    }),201);
    const {id:reporterId}=profile;
    const {types}=await json<{types:{id:string;subtask:boolean}[]}>(await request.get('/api/projects/'+project.id+'/issue-options'),200);
    const name='Отзыв об оборудовании';
    const titleId=randomUUID();
    const label='Отправить отзыв';
    const template={
      name,description:'Расскажите, что произошло с терминалом и на каком складе.',
      access:'public',reporterId,typeId:types.find(type=>!type.subtask)!.id,
      collector:{origins:[allowed.origin],buttonText:label,environment:['pageUrl','browser','os']},
      fields:[
        {id:titleId,label:'Тема',kind:'text',mapping:'title',required:true},
        {id:randomUUID(),label:'Обстоятельства',kind:'textarea',mapping:'description'},
      ],
    };
    const {id}=await json<{id:string}>(await request.post('/api/projects/'+project.id+'/forms',{headers,data:template}),201);
    await json(await request.patch('/api/profile',{headers,data:{name:profile.name,language:'ru',theme:'system'}}),200);
    await page.goto('/projects/'+project.id+'/settings/forms');
    await page.getByRole('button',{name:'Код виджета'}).click();
    const dialog=page.getByRole('dialog',{name:'Код виджета'});
    const code=dialog.getByRole('textbox',{name:'Код виджета'});
    const widget=taskcup+'/api/forms/collector/'+id;
    await expect(code).toBeFocused();
    await expect(code).toHaveValue(new RegExp('src="'+widget+'/embed\\.js"'));
    const script=await code.inputValue();
    await captureScreen(page,'forms','collector-code');
    const html=(embed:string)=>`<!doctype html><html lang="ru"><head><meta charset="utf-8"><style>
      :root {color-scheme:light dark} body {margin:0} iframe {margin:auto}
      </style></head><body>${embed}</body></html>`;
    allowed.content(html(script));
    denied.content(html(script));
    for (const [language,context] of [['ru',guest],['en',english]] as const) {
      const external=await context.newPage();
      await external.goto(allowed.origin+'/returns');
      const trigger=external.getByRole('button',{name:label});
      await trigger.click();
      const modal=external.getByRole('dialog',{name});
      const embedded=modal.frameLocator('iframe');
      const consent=language==='ru'?'Передать данные об окружении':'Include environment information';
      await expect(embedded.getByRole('checkbox',{name:consent})).toBeVisible();
      await expect(embedded.getByRole('checkbox',{name:consent})).not.toBeChecked();
      for (const colorScheme of ['light','dark'] as const) {
        await external.emulateMedia({colorScheme});
        for (const width of [1440,390]) {
          await external.setViewportSize({width,height:width===390?844:960});
          expect(await embedded.locator('html').evaluate(root=>root.scrollWidth<=window.innerWidth)).toBe(true);
          await saveEvidenceScreenshot(external, join('forms', 'collector-dialog-'+language+'-'+width+'-'+colorScheme+'.png'), {
            animations:'disabled'
          });
        }
      }
      await embedded.getByRole('textbox',{name:'Тема',exact:true}).press('Escape');
      await expect(modal).not.toBeVisible();
      await expect(trigger).toBeFocused();
      // Chromium can suppress the response event for a denied cross-origin script.
      await external.goto(denied.origin+'/returns');
      await expect(trigger).toHaveCount(0);
      await external.close();
    }
    await dialog.getByRole('button',{name:'Встраиваемая форма'}).click();
    await expect(code).toHaveValue(new RegExp('src="'+widget+'"'));
    const site=await guest.newPage();
    allowed.content(html(await code.inputValue()));
    denied.content(html(await code.inputValue()));
    const errors:string[]=[];
    site.on('pageerror',error=>errors.push(error.message));
    await site.goto(allowed.origin+'/test-collector');
    const frame=site.frameLocator('iframe');
    await expect(frame.getByRole('heading',{name:'Отзыв об оборудовании'})).toBeVisible();
    for (const colorScheme of ['light','dark'] as const) {
      await site.emulateMedia({colorScheme});
      for (const width of [1440,390]) {
        await site.setViewportSize({width,height:width===390?844:960});
        expect(await frame.locator('html').evaluate(root=>root.scrollWidth<=window.innerWidth)).toBe(true);
        await saveEvidenceScreenshot(site, join('forms', 'collector-ru-'+width+'-'+colorScheme+'.png'), {animations:'disabled'});
      }
    }
    const title=frame.getByRole('textbox',{name:'Тема',exact:true});
    await title.fill('Сломан сканер на терминале');
    await title.press('Tab');
    const details=frame.getByRole('textbox',{name:'Обстоятельства'});
    await expect(details).toBeFocused();
    await details.fill('Проверили два пропуска, экран остаётся пустым.');
    await frame.getByRole('textbox',{name:'Ваш адрес электронной почты'}).fill(uniqueEmail('feedback'));
    await frame.getByRole('button',{name:'Отправить отзыв'}).press('Enter');
    await expect(frame.getByRole('status')).toHaveText('Спасибо! Ответ отправлен.',{timeout:120_000});
    expect(errors).toEqual([]);
    const rejected=site.waitForResponse(response=>response.url()===widget && response.status()===404);
    await site.goto(denied.origin+'/test-collector');
    await rejected;
    await expect(frame.getByRole('heading',{name:'Отзыв об оборудовании'})).toHaveCount(0);

    const attachmentId=randomUUID();
    const locationId=randomUUID();
    await json(await request.patch('/api/projects/'+project.id+'/forms/'+id,{headers,data:{
      ...template,version:1,collector:{...template.collector,trigger:'custom'},
      fields:[...template.fields,{id:attachmentId,label:'Снимок экрана',kind:'attachment'},
        {id:locationId,label:'Место обращения',kind:'cascade',options:[
          {value:'warehouse',label:'Склад'},{value:'gate',label:'Проходная'},
          {value:'dock-3',label:'Док 3',parent:'warehouse'},{value:'desk',label:'Стойка',parent:'gate'},
        ]}],
    }}),200);
    allowed.content(html(`<button type="button" id="taskcup-feedback">Обратиться в поддержку</button>
      <script src="${widget}/embed.js" referrerpolicy="origin"></script>
      <script>
        document.getElementById('taskcup-feedback').addEventListener('click', () => {
          window.TaskcupIssueCollector['${id}'].open({fieldValues: {
            '${titleId}': 'Сканер не читает накладную', '${locationId}': ['warehouse','dock-3'],
          }});
        });
      </script>`));
    await site.goto(allowed.origin+'/orders/current?credential=redact-me');
    await expect(site.getByRole('button',{name:label})).toHaveCount(0);
    await site.getByRole('button',{name:'Обратиться в поддержку'}).click();
    await expect(frame.getByRole('textbox',{name:'Тема',exact:true})).toHaveValue('Сканер не читает накладную');
    await expect(frame.getByRole('combobox',{name:'Основной вариант'})).toHaveValue('warehouse');
    await expect(frame.getByRole('combobox',{name:'Уточнение'})).toHaveValue('dock-3');
    await frame.getByRole('combobox',{name:'Основной вариант'}).selectOption('gate');
    await expect(frame.getByRole('combobox',{name:'Уточнение'})).toHaveValue('');
    await frame.getByRole('combobox',{name:'Уточнение'}).selectOption('desk');
    await frame.getByRole('checkbox',{name:'Передать данные об окружении'}).check();
    await frame.getByRole('textbox',{name:'Ваш адрес электронной почты'}).fill(uniqueEmail('collector'));
    await frame.getByLabel('Снимок экрана').setInputFiles({name:'терминал.txt',mimeType:'text/plain',
      buffer:Buffer.from('При сканировании накладной терминал показывает пустой экран.')});
    await frame.getByRole('button',{name:label}).click();
    await expect(frame.getByRole('status')).toHaveText('Спасибо! Ответ отправлен.',{timeout:120_000});
    const listing=await json<{items:{key:string;title:string}[]}>(await request.get('/api/projects/'+project.id+'/issues'),200);
    const submitted=listing.items.find(item=>item.title==='Сканер не читает накладную');
    expect(submitted).toBeDefined();
    const recorded=await json<{extensions:{environment:string}}>(await request.get('/api/issues/'+submitted!.key),200);
    expect(recorded.extensions.environment).toContain('Page URL: '+allowed.origin+'/orders/current');
    expect(recorded.extensions.environment).toContain('Browser: Chrome');
    expect(recorded.extensions.environment).not.toContain('credential');

    for (const language of ['ru','en'] as const) {
      const copy=language==='ru'
        ? {edit:'Настроить форму',embed:'Код виджета',mode:'Как открыть форму',context:'Данные об окружении'}
        : {edit:'Configure form',embed:'Embed code',mode:'How to open the form',context:'Environment information'};
      await json(await request.patch('/api/profile',{headers,data:{name:profile.name,language,theme:'system'}}),200);
      await page.goto('/projects/'+project.id+'/settings/forms');
      await page.getByRole('button',{name:copy.edit}).click();
      const editor=page.getByRole('dialog',{name:copy.edit});
      await expect(editor.getByRole('combobox',{name:copy.mode})).toHaveValue('custom');
      const environment=editor.getByRole('group',{name:copy.context});
      await expect(environment.getByRole('checkbox',{checked:true})).toHaveCount(3);
      await captureScreen(page,'forms','collector-settings',undefined,()=>environment.scrollIntoViewIfNeeded(),language);
      await page.keyboard.press('Escape');
      await page.getByRole('button',{name:copy.embed}).click();
      const snippet=page.getByRole('dialog',{name:copy.embed}).getByRole('textbox',{name:copy.embed});
      await expect(snippet).toHaveValue(/TaskcupIssueCollector/);
      await captureScreen(page,'forms','collector-custom-code',undefined,undefined,language);
    }

    const standalone=await json<{id:string}>(await request.post('/api/projects/'+project.id+'/forms',{headers,data:{
      name:'Заявка на ремонт терминала',description:'Укажите склад, модель терминала и обстоятельства поломки.',
      access:'public',reporterId,typeId:types.find(type=>!type.subtask)!.id,
      fields:[
        {id:randomUUID(),label:'Тема заявки',kind:'text',mapping:'title',required:true},
        {id:randomUUID(),label:'Описание поломки',kind:'textarea',mapping:'description'},
      ],
    }}),201);
    const publicPage=await guest.newPage();
    await publicPage.goto(taskcup+'/forms/share/'+standalone.id);
    await expect(publicPage.getByRole('heading',{name:'Заявка на ремонт терминала'})).toBeVisible();
    await publicPage.getByRole('textbox',{name:'Ваш адрес электронной почты'}).fill(uniqueEmail('request'));
    await publicPage.getByRole('textbox',{name:'Тема заявки'}).fill('Терминал на пандусе не отвечает');
    await publicPage.getByRole('textbox',{name:'Описание поломки'}).fill('После перезапуска терминал показывает пустой экран.');
    await captureScreen(publicPage,'forms','share-public');
    await publicPage.getByRole('button',{name:'Отправить',exact:true}).click();
    await expect(publicPage.getByRole('heading',{name:'Ответ отправлен'})).toBeFocused({timeout:120_000});
    await expect(publicPage.getByRole('link',{name:'Открыть задачу'})).toHaveCount(0);
    await captureScreen(publicPage,'forms','share-public-submitted');
  } finally {
    await Promise.all([guest.close(),english.close()]);
    await Promise.all([allowed.close(),denied.close()]);
    await json(await request.patch('/api/profile',{headers,data:{name:profile.name,language:profile.language,theme:profile.theme}}),200);
    const {version}=await json<{version:number}>(await request.get('/api/admin/policies'),200);
    await json(await request.put('/api/admin/policies',{headers,data:{...original,version}}),200);
  }
});
