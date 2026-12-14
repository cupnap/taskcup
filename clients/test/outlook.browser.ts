import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {test,expect} from '@playwright/test';

const origin='https://taskcup.example.test';
const addin='https://mail.example.test/taskcup';
const project='00000000-0000-4000-8000-000000000001';
const item='AAMkAGVmMDEzNjIyLTNkYTMt';
const credential='toa_'+'y'.repeat(43);
const code='toc_'+'x'.repeat(43);
const subject='Не обновились остатки доставки';

const office=`
  window.Office={
    onReady(callback){callback();},
    EventType:{DialogMessageReceived:'message',DialogEventReceived:'event'},
    context:{
      displayLanguage:'ru-RU',
      mailbox:{item:{itemType:'message',itemId:${JSON.stringify(item)},subject:${JSON.stringify(subject)},
        body:{getAsync(type,callback){callback({status:'succeeded',value:'Склад сообщает о сбое загрузки.'});}}}},
      ui:{displayDialogAsync(href,options,callback){
        const url=new URL(href);
        callback({status:'succeeded',value:{
          close(){},
          addEventHandler(kind,handle){
            if(kind==='message') handle({
              origin:url.origin,
              message:JSON.stringify({iss:${JSON.stringify(origin)},code:${JSON.stringify(code)},state:url.searchParams.get('state')}),
            });
          },
        }});
      }},
    },
  };
`;

for (const [width,height] of [[1440,1000],[390,900]] as const) for (const mode of ['light','dark'] as const) {
  test(`Outlook read-item host fixture at ${width} ${mode} — https://learn.microsoft.com/en-us/javascript/api/outlook/office.body`,async ({page})=>{
    await page.setViewportSize({width,height});
    await page.emulateMedia({colorScheme:mode});
    const messages:unknown[]=[];
    const errors:Error[]=[];
    page.on('pageerror',error=>errors.push(error));
    const out=resolve('clients/dist/outlook');
    await page.route('**/*',async route=>{
      const url=new URL(route.request().url());
      if (url.hostname==='appsforoffice.microsoft.com') {
        await route.fulfill({contentType:'application/javascript',body:office});
      } else if (url.href.startsWith(addin+'/')) {
        const path=url.pathname.slice('/taskcup/'.length);
        if (!/^(?:index\.html|assets\/[\w.-]+\.(?:css|js))$/.test(path)) return route.abort();
        const mime=path.endsWith('.css')?'text/css':path.endsWith('.js')?'application/javascript':'text/html';
        await route.fulfill({contentType:mime,body:await readFile(resolve(out,path))});
      } else if(url.origin===origin) {
        const headers={'access-control-allow-origin':'*','access-control-allow-methods':'GET,POST,OPTIONS',
          'access-control-allow-headers':'authorization,content-type'};
        if (route.request().method()==='OPTIONS') return route.fulfill({status:204,headers});
        const json=(data:unknown,status=200)=>route.fulfill({json:data,status,headers});
        if (url.pathname==='/api/oauth/token') {
          const form=new URLSearchParams(route.request().postData()??'');
          assert.equal(form.get('code'),code);
          assert.equal(form.get('redirect_uri'),addin+'/dialog.html');
          assert.match(form.get('code_verifier')??'',/^[A-Za-z\d_-]{43}$/);
          return json({access_token:credential,token_type:'Bearer',expires_in:3600,scope:'read write'});
        }
        assert.equal(route.request().headers().authorization,'Bearer '+credential);
        assert.equal(route.request().headers().cookie,undefined);
        if (url.pathname==='/api/projects') return json({items:[{id:project,key:'SHIP',name:'Доставка'}],nextCursor:null});
        if (url.pathname==='/api/projects/'+project+'/editor-settings') return json({renderers:{description:'rich',comment:'plain'}});
        if (url.pathname==='/api/projects/'+project+'/issues') {
          messages.push(route.request().postDataJSON());
          return json({key:'SHIP-12'},201);
        }
        if (url.pathname==='/api/issues/SHIP-12') return json({id:project,key:'SHIP-12',projectId:project,title:subject});
        if (url.pathname==='/api/issues/SHIP-12/comments') {
          messages.push(route.request().postDataJSON());
          return json({id:project},201);
        }
        await route.abort();
      } else await route.abort();
    });
    async function snapshot(name:string) {
      if (process.env.EVIDENCE_DIR) await page.screenshot({
        path:resolve(process.env.EVIDENCE_DIR,'outlook-'+name+'-'+width+'-'+mode+'.png'),fullPage:true,
      });
    }
    await page.goto(addin+'/index.html');
    const connect=page.getByRole('button',{name:'Подключить Taskcup'});
    await expect(connect).toBeEnabled();
    await snapshot('connect');
    await page.keyboard.press('Tab');
    await expect(connect).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByLabel('Заголовок')).toHaveValue(subject);
    await expect(page.getByLabel('Заголовок')).toBeFocused();
    const layout=await page.evaluate(()=>({
      width:document.documentElement.scrollWidth,
      background:getComputedStyle(document.body).backgroundColor,
    }));
    assert.ok(layout.width<=width);
    assert.equal(layout.background,mode==='dark'?'rgb(21, 25, 29)':'rgb(247, 248, 250)');
    await page.getByLabel('Проект',{exact:true}).selectOption(project);
    await snapshot('message');
    await page.getByRole('button',{name:'Создать задачу',exact:true}).click();
    await expect(page.getByRole('status')).toHaveText('Задача создана · SHIP-12');
    await expect(page.getByRole('link',{name:'Открыть задачу'})).toHaveAttribute('href',origin+'/browse/SHIP-12');
    await page.getByRole('button',{name:'Добавить ещё одну запись из письма'}).click();
    await page.getByLabel('Ключ задачи').fill('ship-12');
    await page.getByRole('button',{name:'Добавить к задаче',exact:true}).click();
    await expect(page.getByRole('status')).toHaveText('Комментарий добавлен · SHIP-12');
    assert.deepEqual(messages,[
      {title:subject,description:{type:'doc',version:1,
        content:[{type:'paragraph',content:[{type:'text',text:'Склад сообщает о сбое загрузки.'}]}]}},
      {body:subject+'\n\nСклад сообщает о сбое загрузки.'},
    ]);
    assert.deepEqual(errors,[]);
  });
}
