import {saveEvidenceScreenshot} from './screenshots';
import { type Page } from '@playwright/test';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { expect, projectKey, signIn, test } from './fixtures';

test.use({trace:'off',locale:'ru-RU'});
async function capture(page:Page,screen:string) {
  for (const width of [1440,390]) {
    await page.setViewportSize({width,height:width===390?844:960});
    for (const theme of ['light','dark'] as const) {
      await page.emulateMedia({colorScheme:theme,reducedMotion:'reduce'});
      await expect(page.locator('html')).toHaveAttribute('lang','ru');
      if (screen==='issue') await expect(page.frameLocator('article.issue-card iframe').frameLocator('iframe').locator('html'))
        .toHaveAttribute('data-theme',theme);
      if (screen==='connector-admin') await expect(page.frameLocator('iframe[title="Коннектор Zapier"]').frameLocator('iframe').locator('html'))
        .toHaveAttribute('data-theme',theme);
      await page.evaluate(()=>document.fonts.ready);
      expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await saveEvidenceScreenshot(page, 'plugins-'+screen+'-ru-'+width+'-'+theme+'.png', {animations:'disabled', fullPage:true});
    }
  }
  await page.setViewportSize({width:1440,height:960});
  await page.emulateMedia({colorScheme:'light'});
}

test('review and install a native connector from a single ZIP in the browser',{tag:'@fixture:plugin-comments'},async ({page,baseURL,administrator})=>{
  const headers=await signIn(page.request,administrator,baseURL!);
  expect((await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}})).status()).toBe(200);
  await page.goto('/admin/plugins');
  await page.getByTestId('plugin-install').click();
  await page.getByTestId('plugin-bundle').setInputFiles(join(process.env.EVIDENCE_DIR!,'packages','zapier.zip'));
  await page.getByTestId('plugin-bundle-preview').click();
  await expect(page.getByText('Коннектор Zapier',{exact:true})).toBeVisible();
  await expect(page.getByText('Подключение Taskcup к Zapier.',{exact:true})).toBeVisible();
  await expect(page.getByTestId('plugin-archive')).toHaveCount(0);
  await capture(page,'connector-archive-preview');
  await page.getByTestId('plugin-consent').click();
  const row=page.getByTestId('plugin-row-connector-zapier');
  await expect(row).toBeVisible();
  const module=page.getByRole('link',{name:'Коннектор Zapier',exact:true});
  await module.click();
  await expect(page.getByRole('navigation',{name:'Хлебные крошки',exact:true})).toHaveCount(1);
  const frame=page.frameLocator('iframe[title="Коннектор Zapier"]').frameLocator('iframe');
  await expect(frame.getByRole('button',{name:'Открыть OAuth-приложения'})).toBeVisible();
  await capture(page,'connector-admin');
  expect((await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'es',theme:'system'}})).status()).toBe(200);
  await page.reload();
  const spanish=page.frameLocator('iframe[title="Conector de Zapier"]').frameLocator('iframe');
  await expect(spanish.locator('html')).toHaveAttribute('lang','es');
  await expect(spanish.getByRole('heading',{name:'Conector de Zapier'})).toBeVisible();
  expect((await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}})).status()).toBe(200);
  await page.goto('/admin/plugins');
  await row.getByTestId('plugin-toggle').click();
  await expect(module).toHaveCount(0);
  await row.getByTestId('plugin-remove').click();
  await row.getByRole('group',{name:'Удалить'}).getByRole('button',{name:'Удалить',exact:true}).click();
  await expect(row).toHaveCount(0);
});

test('install both plugins, read a scoped issue in an isolated panel and stop event comments on disable',
  {tag:'@fixture:plugin-comments'},async ({page,baseURL,administrator})=>{
  test.setTimeout(150000);
  const account=administrator;
  const headers=await signIn(page.request,account,baseURL!);
  expect((await page.request.patch('/api/profile',{headers,data:{name:account.name,language:'ru',theme:'system'}})).status()).toBe(200);
  const p=await page.request.post('/api/projects',{headers,data:{key:projectKey('PL'),name:'Планирование выездов'}});
  expect(p.status()).toBe(201);
  const project=await p.json() as {id:string;key:string};
  const create=async(title:string)=>{
    const res=await page.request.post('/api/projects/'+project.id+'/issues',{headers,data:{title}});
    expect(res.status()).toBe(201);
    return await res.json() as {key:string;title:string};
  };
  const installed=async(key:string,enabled=true)=>{
    const list=await page.request.get('/api/admin/plugins');
    return (await list.json()).items.some((item:{key:string;enabled:boolean})=>item.key===key && item.enabled===enabled);
  };
  await page.goto('/admin/plugins');
  const staticDir=join(process.cwd(),'examples/plugins/issue-panel');
  await page.getByTestId('plugin-install').click();
  await capture(page,'manifest');
  await page.getByTestId('plugin-manifest-file').setInputFiles(join(staticDir,'manifest.json'));
  await page.getByTestId('plugin-preview').click();
  await page.getByTestId('plugin-archive').setInputFiles(join(staticDir,'panel.zip'));
  await expect.soft(page.getByRole('button',{name:'Выбрать файл'})).toBeVisible({timeout:1000});
  await expect.soft(page.getByText('panel.zip',{exact:true})).toBeVisible({timeout:1000});
  await expect.soft(page.getByText('Позволяет просматривать проекты и задачи в области установки.')).toBeVisible({timeout:1000});
  await expect.soft(page.getByText('read',{exact:true})).toHaveCount(0,{timeout:1000});
  await expect(page.getByText('Действует во всех проектах')).toBeVisible();
  await page.getByRole('button',{name:'Убрать файл'}).click();
  const zip=Array.from(await readFile(join(staticDir,'panel.zip')));
  const transfer=await page.evaluateHandle(bytes=>{
    const data=new DataTransfer();
    data.items.add(new File([Uint8Array.from(bytes)],'Панель поставок.zip',{type:'application/zip'}));
    return data;
  },zip);
  await page.getByRole('group',{name:'Архив плагина (.zip)'}).dispatchEvent('drop',{dataTransfer:transfer});
  await transfer.dispose();
  await expect(page.getByText('Панель поставок.zip',{exact:true})).toBeVisible();
  await capture(page,'consent');
  await page.getByTestId('plugin-consent').click();
  await expect.poll(()=>installed('issue-panel')).toBe(true);
  await page.getByTestId('plugin-install').click();
  await page.getByTestId('plugin-manifest-url').fill('http://plugin-comments:3201/manifest.json');
  await page.getByTestId('plugin-preview').click();
  await page.getByTestId('plugin-scope').selectOption('projects');
  await page.getByTestId('plugin-project-'+project.id).check();
  await expect(page.getByText('Действует в проектах: '+project.key)).toBeVisible();
  await capture(page,'project-consent');
  await page.getByTestId('plugin-consent').click();
  await expect.poll(()=>installed('issue-comments')).toBe(true);
  await expect(page.getByTestId('plugin-row-issue-comments')).toBeVisible();
  await expect(page.getByTestId('plugin-row-issue-panel').getByText('Действует во всех проектах')).toBeVisible();
  await expect(page.getByTestId('plugin-row-issue-comments').getByText('Действует в проектах: '+project.key)).toBeVisible();
  await capture(page,'catalog');
  const quotaButton=page.getByTestId('plugin-row-issue-comments').getByRole('button',{name:'Квоты хранилищ'});
  await quotaButton.click();
  const quotas=page.getByRole('dialog',{name:'Квоты хранилищ'});
  const storageBytes=quotas.getByLabel('Ключи, сущности и объекты (байт)');
  await expect(storageBytes).toHaveValue('1048576');
  await capture(page,'storage-quotas');
  await storageBytes.fill('2097152');
  await quotas.getByRole('button',{name:'Сохранить изменения',exact:true}).click();
  await expect(quotas.getByText('Квоты хранилищ сохранены.')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(quotas).toHaveCount(0);
  const limitsButton=page.getByRole('button',{name:'Лимиты архивов',exact:true});
  await limitsButton.click();
  const limits=page.getByRole('dialog',{name:'Лимиты архивов'});
  await expect(limits).toBeVisible();
  await capture(page,'archive-limits');
  await page.keyboard.press('Escape');
  await expect(limits).toHaveCount(0);
  await page.getByRole('button',{name:'Журнал жизненного цикла'}).click();
  await expect(page.locator('.plugin-log').filter({hasText:'issue-comments'}).first()).toBeVisible();
  await capture(page,'journal');

  const subscription=await page.request.get('/api/projects/'+project.id+'/webhooks');
  expect(subscription.status()).toBe(200);
  const {items:[hook]}=await subscription.json() as {items:{id:string}[]};
  await page.goto('/projects/'+project.id+'/settings/webhooks?webhook='+hook!.id);
  await expect(page.getByText('Этой подпиской управляет плагин.')).toBeVisible();
  await capture(page,'managed-webhook');
  await page.getByRole('link',{name:'issue-comments',exact:true}).click();
  await expect(page.getByTestId('plugin-row-issue-comments')).toBeVisible();
  await expect(page.getByTestId('plugin-row-issue-panel')).toHaveCount(0);

  const issue=await create('Согласовать доставку в Мурманск');
  const comments=async(key:string)=>{
    const res=await page.request.get('/api/issues/'+key+'/comments');
    expect(res.status()).toBe(200);
    return (await res.json()).items.map((item:{body:string})=>item.body) as string[];
  };
  await expect.poll(()=>comments(issue.key)).toEqual(['Получено плагином Taskcup']);
  await page.goto('/browse/'+issue.key);
  const wrapper=page.locator('iframe[title="Сводка задачи"]');
  const child=wrapper.contentFrame().locator('iframe');
  await expect(child.contentFrame().locator('#title')).toHaveText(issue.title);
  await expect(child.contentFrame().locator('#key')).toHaveText(issue.key);
  expect(await wrapper.getAttribute('src')).toMatch(/^\/api\/plugins\/frames\//);
  expect((await wrapper.getAttribute('sandbox'))?.split(/\s+/).sort())
    .toEqual(['allow-forms','allow-popups','allow-same-origin','allow-scripts']);
  expect((await child.getAttribute('sandbox'))?.split(/\s+/).sort())
    .toEqual(['allow-forms','allow-popups','allow-scripts']);
  const isolated=await child.contentFrame().locator('body').evaluate(()=>{
    const blocked=(read:()=>unknown)=>{ try { read(); return false; } catch { return true; } };
    return {cookie:blocked(()=>document.cookie),storage:blocked(()=>window.localStorage),host:blocked(()=>window.top!.document)};
  });
  expect(isolated).toEqual({cookie:true,storage:true,host:true});
  const hostUrl=page.url();
  const blocked=await child.contentFrame().locator('body').evaluate(()=>{
    try { window.top!.location.href='about:blank#sandbox-probe'; return false; } catch { return true; }
  });
  expect(blocked).toBe(true);
  expect(page.url()).toBe(hostUrl);
  const replies=await child.contentFrame().locator('body').evaluate(async(_body,issueKey)=>{
    return new Promise<{received:string[];status:number}>((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error('Bridge did not respond')),5000);
      const received:string[]=[];
      const listen=(event:MessageEvent)=>{
        if (event.source!==window.parent || event.data?.type!=='response') return;
        received.push(event.data.id);
        if (event.data.id==='denied-write') {
          clearTimeout(timer);
          removeEventListener('message',listen);
          resolve({received,status:event.data.error?.status});
        }
      };
      addEventListener('message',listen);
      window.top!.postMessage({type:'flag',id:'wrong-source',text:'Постороннее сообщение'},'*');
      window.parent.postMessage({type:'flag',id:'bad-schema',text:'Некорректное сообщение',extra:true},'*');
      window.parent.postMessage({type:'request',id:'denied-write',path:'/issues/'+issueKey,method:'PATCH',body:{title:'Уточнить маршрут'}},'*');
    });
  },issue.key);
  expect(replies).toEqual({received:['denied-write'],status:403});
  await expect(page.getByText('Постороннее сообщение')).toHaveCount(0);
  await expect(page.getByText('Некорректное сообщение')).toHaveCount(0);
  await capture(page,'issue');
  await page.goto('/admin/plugins');
  for (const key of ['issue-panel','issue-comments']) {
    await page.getByTestId('plugin-row-'+key).getByTestId('plugin-toggle').click();
    await expect.poll(()=>installed(key,false)).toBe(true);
  }
  const next=await create('Передать маршрут следующей смене');
  await page.goto('/browse/'+next.key);
  await expect(page.getByRole('heading',{name:next.title,exact:true})).toBeVisible();
  await expect(page.locator('iframe')).toHaveCount(0);
  // Leave a live observer running for several worker cycles, including its initial poll.
  const until=Date.now()+1500;
  do { expect(await comments(next.key)).toEqual([]); await new Promise(resolve=>setTimeout(resolve,100)); } while (Date.now()<until);
  // Install a new version with additional modules, keeping the previous installation disabled during consent.
  await page.goto('/admin/plugins');
  const row=page.getByTestId('plugin-row-issue-panel');
  await row.getByTestId('plugin-update').click();
  const sample=JSON.parse(await readFile(join(staticDir,'manifest.json'),'utf8'));
  const modules=[
    {key:'dispatch',slot:'issue.action',title:{ru:'Открыть сводку',en:'Open issue summary'}},
    {key:'fleet',slot:'project.tab',title:{ru:'Маршруты',en:'Routes'},condition:{projectId:project.id}},
    {key:'settings',slot:'admin.page',title:{ru:'Настройки маршрутов',en:'Route settings'}},
    {key:'schedule',slot:'dashboard.widget',title:{ru:'Расписание маршрутов',en:'Route schedule'}},
  ];
  const upgrade={...sample,version:'1.1.0',scopes:['read','write'],
    modules:[...sample.modules,...modules.map(m=>({...m,url:'/index.html'}))]};
  await page.getByTestId('plugin-manifest-file').setInputFiles({name:'update.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(upgrade))});
  await page.getByTestId('plugin-preview').click();
  await expect(page.getByText('Новая область')).toBeVisible();
  await page.getByTestId('plugin-archive').setInputFiles(join(staticDir,'panel.zip'));
  await page.getByTestId('plugin-consent').click();
  await expect(row.getByText('1.1.0')).toBeVisible();
  await row.getByTestId('plugin-toggle').click();
  await expect.poll(()=>installed('issue-panel')).toBe(true);
  await page.getByRole('link',{name:'Настройки маршрутов'}).click();
  await expect(page).toHaveURL(/\/admin\/plugins\/[a-f0-9-]+\/settings$/);
  await expect(page.locator('iframe[title="Настройки маршрутов"]')).toBeVisible();
  await page.goto('/projects/'+project.id);
  await page.getByRole('link',{name:'Маршруты',exact:true}).click();
  await expect(page.locator('iframe[title="Маршруты"]')).toBeVisible();
  await page.goto('/dashboards');
  await expect(page.locator('iframe[title="Расписание маршрутов"]')).toBeVisible();
  await page.goto('/browse/'+next.key);
  await page.getByText('Действия плагинов',{exact:true}).click();
  await page.getByRole('button',{name:'Открыть сводку',exact:true}).click();
  await expect(page.getByRole('dialog').frameLocator('iframe').frameLocator('iframe').locator('#title')).toHaveText(next.title);
  await page.goto('/admin/plugins');
  expect((await page.request.patch('/api/profile',{headers,data:{name:account.name,language:'en',theme:'system'}})).status()).toBe(200);
  await page.reload();
  await expect(page.getByRole('heading',{name:'Plugins',exact:true})).toBeVisible();
  await page.getByTestId('plugin-install').click();
  await expect(page.getByRole('button',{name:'Choose file',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Cancel',exact:true}).click();
  await page.getByRole('link',{name:'Route settings'}).click();
  await expect(page.frameLocator('iframe[title="Route settings"]').locator('iframe')).toHaveAttribute('title','Route settings');
  await page.goto('/admin/plugins');
  for (const key of ['issue-panel','issue-comments']) {
    const item=page.getByTestId('plugin-row-'+key);
    await item.getByTestId('plugin-remove').click();
    await item.getByTestId('plugin-confirm-remove').click();
    await expect(item).toHaveCount(0);
  }
  expect((await page.request.patch('/api/profile',{headers,data:{name:account.name,language:'ru',theme:'system'}})).status()).toBe(200);
});

test('the execution journal opens for the local remote plugin and explains an empty schedule',async ({page,baseURL,administrator})=>{
  const headers=await signIn(page.request,administrator,baseURL!);
  expect((await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}})).status()).toBe(200);
  const source=JSON.parse(await readFile(join(process.cwd(),'examples/plugins/issue-comments/manifest.json'),'utf8')) as Record<string,unknown>;
  const manifest={...source,events:[],triggers:{
    scheduled:[{key:'daily-receipts',interval:'day',path:'/receipts'}],
    web:[{key:'carrier-receipt',path:'/receipts'}],
  }};
  const install=await page.request.post('/api/admin/plugins',{headers,data:{manifest,consent:true}});
  expect(install.status()).toBe(202);
  const {id}=await install.json() as {id:string};
  await expect.poll(async()=>{
    const operation=await page.request.get('/api/admin/plugins/operations/'+id);
    return ((await operation.json()) as {status:string}).status;
  }).toBe('done');
  await page.goto('/admin/plugins');
  const row=page.getByTestId('plugin-row-issue-comments');
  await row.getByRole('button',{name:'Журнал запусков',exact:true}).click();
  const journal=page.getByRole('dialog',{name:'Журнал запусков «Отметка о получении»'});
  await expect(journal.getByText('Здесь появятся запуски триггеров, очередей и действий плагина.')).toBeVisible();
  await expect(journal.getByRole('heading',{name:'За последние 24 часа'})).toBeVisible();
  await capture(page,'runtime-journal');
  await page.keyboard.press('Escape');
  await expect(journal).toHaveCount(0);
  await row.getByRole('button',{name:'Веб-триггеры',exact:true}).click();
  const web=page.getByRole('dialog',{name:'Веб-триггеры',exact:true});
  await expect(web.getByLabel('Триггер',{exact:true})).toHaveValue('carrier-receipt');
  await capture(page,'web-triggers');
  await web.getByRole('button',{name:'Выпустить URL'}).click();
  await expect(web.getByLabel('Секретный URL')).toHaveValue(/\/api\/plugins\/web\/[A-Za-z0-9_-]{43}$/);
  await page.keyboard.press('Escape');
  await expect(web).toHaveCount(0);
  await row.getByTestId('plugin-remove').click();
  await row.getByTestId('plugin-confirm-remove').click();
  await expect(row).toHaveCount(0);
});
