import {expect,projectKey,signIn,test} from './fixtures';
import {captureScreen} from './screen-audit';

test('administrators preview a remote project, map people and control subsequent imports',async({page,baseURL,administrator})=>{
  const headers=await signIn(page.request,administrator,baseURL!);
  const created=await page.request.post('/api/projects',{headers,data:{key:projectKey('DEPOT'),name:'Складские операции'}});
  expect(created.status()).toBe(201);
  const {id}=await created.json() as {id:string};
  const directory='/projects/'+id+'/peer-sites';
  const site={id:'a4669ce8-cae4-4550-89a8-19aa20b9d1c5',name:'Складской терминал',version:1,
    provider:'jira-cloud',baseUrl:'https://warehouse.example.test',enabled:true,available:true,projectSync:true};
  const project={id:'10000',key:'SHOP',name:'Заказы магазина'};
  const api='/api'+directory+'/'+site.id+'/project-sync';
  const targets={statuses:[{id:'todo',name:'Открыто'}],types:[],priorities:[],people:[{id:'warehouse',name:'Склад'}]};
  const options={statuses:[{id:'open',name:'Ожидает отгрузки',suggested:'todo'}],types:[],priorities:[],
    people:[{id:'dispatch',name:'Диспетчер',suggested:null}]};
  const preview={project,options,targets,counts:{issues:124,comments:238,attachments:19,worklogs:12,people:8},
    keyOccupied:false,problems:[{reason:'restricted',count:3}]};
  let pass:{phase:string;state:string;direction:string;processed:number;projectId:string;problems:typeof preview.problems}|null=null;
  const actions:string[]=[];
  let pendingLinks=0;
  await page.route('**/api'+directory+'?**',route=>route.fulfill({json:{items:[site],nextCursor:null}}));
  await page.route('**'+api+'/**',async route=>{
    const action=new URL(route.request().url()).pathname.split('/').pop();
    switch (action) {
      case 'passes': return route.fulfill({json:{items:pass?[{...project,phase:pass.phase,state:pass.state,
        scanned:pass.processed,snapshotTotal:preview.counts.issues}]:[],next:null}});
      case 'projects': return route.fulfill({json:{items:[project],next:null}});
      case 'status': return route.fulfill({json:{pass}});
      case 'preview': return route.fulfill({json:preview});
      case 'start': {
        expect(route.request().postDataJSON()).toEqual({remoteProject:project.id,targetKey:project.key,snapshotTotal:preview.counts.issues,mapping:{
          statuses:{open:'todo'},types:{},priorities:{},people:{dispatch:'warehouse'},
        }});
        pass={phase:'snapshot',state:'running',direction:'inbound',processed:36,projectId:id,problems:preview.problems};
        return route.fulfill({json:{pass}});
      }
      case 'control': {
        const {operation}=route.request().postDataJSON() as {operation:string};
        expect(pass).toBeTruthy();
        actions.push(operation);
        if (operation==='disconnect' && pendingLinks) return route.fulfill({status:409,json:{error:{
          code:'PROJECT_CUTOVER_PENDING',message:'The transfer still has pending work.',
          details:{relations:pendingLinks,files:1,details:2,history:0},
        }}});
        if (operation==='enable-writeback') pass!.direction='both';
        else if (operation==='disable-writeback') pass!.direction='inbound';
        else pass!.state=operation==='pause'?'paused':['disconnect','force-disconnect'].includes(operation)?'disconnected':'running';
        return route.fulfill({json:{pass}});
      }
      default: throw new Error('Unexpected project synchronization request');
    }
  });
  await page.goto('/projects/'+id+'/settings/peer-sites');
  await page.getByRole('button',{name:'Перенести проект',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Складской терминал'});
  await dialog.getByLabel('Исходный проект').selectOption(project.id);
  await dialog.getByRole('button',{name:'Предпросмотр'}).click();
  await expect(dialog.getByText('124',{exact:true})).toBeVisible();
  expect(pass).toBeNull();
  await captureScreen(page,'project-sync','preview',['light'],undefined,'ru',{fullPage:false});
  await dialog.getByText('Люди',{exact:true}).last().click();
  await dialog.getByRole('combobox',{name:'Диспетчер',exact:true}).selectOption('warehouse');
  await dialog.getByRole('button',{name:'Начать перенос'}).click();
  await expect(dialog.getByText('Обработано задач: 36')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button',{name:'Переносы проектов',exact:true})).toBeVisible();
  const status=page.getByRole('button',{name:'SHOP · Снимок 36 из 124'});
  await expect(status).toBeVisible();
  await captureScreen(page,'project-sync','site-progress',['light']);
  await status.click();
  await expect(dialog.getByLabel('Исходный проект')).toHaveValue(project.id);
  await dialog.getByRole('button',{name:'Приостановить'}).click();
  await dialog.getByRole('button',{name:'Продолжить'}).click();
  await dialog.getByRole('button',{name:'Разрешить запись в источник'}).click();
  expect(actions).toEqual(['pause','resume']);
  await captureScreen(page,'project-sync','writeback-confirmation',['light'],undefined,'ru',{fullPage:false});
  await dialog.getByRole('button',{name:'Включить двусторонний обмен'}).click();
  await dialog.getByRole('button',{name:'Отключить',exact:true}).click();
  await dialog.getByRole('button',{name:'Подключить снова'}).click();
  expect(actions).toEqual(['pause','resume','enable-writeback','disconnect','resume']);
  pendingLinks=9;
  await dialog.getByRole('button',{name:'Отключить',exact:true}).click();
  await expect(dialog.getByText('Связи: 9 · Файлы: 1 · Детали: 2 · История: 0')).toBeVisible();
  expect(actions.at(-1)).toBe('disconnect');
  await dialog.getByRole('button',{name:'Всё равно отключить',exact:true}).click();
  await expect(dialog.getByRole('button',{name:'Подключить снова'})).toBeVisible();
  expect(actions.at(-1)).toBe('force-disconnect');
});

test('a project import from a connected site survives disconnection and catches up on the same pair',{
  tag:'@fixture:peer-fixture',
},async({page,playwright,baseURL,administrator})=>{
  test.setTimeout(180_000);
  const headers=await signIn(page.request,administrator,baseURL!);
  const created=await page.request.post('/api/projects',{headers,data:{key:projectKey('DOCK'),name:'Поставки'}});
  expect(created.status()).toBe(201);
  const {id}=await created.json() as {id:string};
  const field=await page.request.post('/api/custom-fields',{headers,data:{name:'Manifest bay',kind:'text'}});
  expect(field.ok(),await field.text()).toBeTruthy();
  const localField=await field.json() as {id:string};
  const locale=async(language:'ru'|'en')=>{
    const saved=await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language,theme:'system'}});
    expect(saved.ok()).toBeTruthy();
  };
  await page.goto('/projects/'+id+'/settings/peer-sites');
  await page.getByRole('button',{name:'Добавить сайт'}).click();
  const add=page.getByRole('dialog',{name:'Добавить сайт'});
  await add.getByLabel('Название сайта').fill('Отгрузки');
  await add.getByLabel('Адрес сайта').fill('https://peer-fixture:9443');
  await add.getByRole('button',{name:'Сохранить'}).click();
  const importProject=page.getByRole('button',{name:'Перенести проект',exact:true});
  await expect(importProject).toBeVisible();
  await importProject.click();
  const settings=page.getByRole('dialog',{name:'Отгрузки'});
  await expect(settings.getByLabel('Синхронизировать задачи',{exact:true})).toHaveCount(0);
  await settings.getByLabel('Почта владельца токена').fill('import@example.test');
  await settings.getByLabel('Токен API',{exact:true}).fill('local-test-token');
  const stored=page.waitForResponse(r=>r.url().endsWith('/sync')&&r.request().method()==='PUT');
  await settings.getByRole('button',{name:'Сохранить'}).click();
  const result=await stored;
  expect(result.ok(),await result.text()).toBeTruthy();
  const dialog=page.getByRole('dialog',{name:'Отгрузки'});
  await dialog.getByLabel('Исходный проект').selectOption('10000');
  const preview=page.waitForResponse(r=>r.url().endsWith('/project-sync/preview'));
  await dialog.getByRole('button',{name:'Предпросмотр'}).click();
  const scanned=await preview;
  expect(scanned.ok(),await scanned.text()).toBeTruthy();
  expect(await scanned.json()).toMatchObject({counts:{issues:1,comments:1,worklogs:1,attachments:0,people:1},
    problems:expect.arrayContaining([{reason:'restricted',count:1},{reason:'restricted-comment',count:1},{reason:'restricted-attachment',count:1}])});
  expect(await scanned.json()).toMatchObject({counts:{fields:4,versions:1,components:1,sprints:1,history:1}});
  for (const language of ['en','ru'] as const) {
    await locale(language);
    await page.reload();
    await page.getByRole('button',{name:language==='ru'?'Перенести проект':'Import project',exact:true}).click();
    await dialog.getByLabel(language==='ru'?'Исходный проект':'Source project').selectOption('10000');
    await dialog.getByRole('button',{name:language==='ru'?'Предпросмотр':'Preview',exact:true}).click();
    const bay=dialog.getByRole('combobox',{name:'Dispatch bay',exact:true});
    await bay.selectOption(localField.id);
    await expect(dialog.getByRole('combobox',{name:'Vendor reference'})).toBeHidden();
    await captureScreen(page,'project-environment','preview',['light'],()=>dialog.getByRole('heading').first().scrollIntoViewIfNeeded(),language,{fullPage:false});
    await captureScreen(page,'project-environment','mapping',['light'],()=>bay.scrollIntoViewIfNeeded(),language,{fullPage:false});
  }
  await expect(dialog.getByText('Пропущены задачи с ограниченным доступом')).toBeVisible();
  expect((await page.request.get('/api/issues/SHOP-15')).status()).toBe(404);
  await dialog.getByText('Люди',{exact:true}).last().click();
  await expect(dialog.getByRole('combobox',{name:'Former warehouse planner',exact:true})).toHaveValue('');
  await captureScreen(page,'project-sync','external-author',['light'],undefined,'ru',{fullPage:false});
  await page.setViewportSize({width:390,height:844});
  const started=page.waitForResponse(r=>r.url().endsWith('/project-sync/start'));
  await dialog.getByRole('button',{name:'Начать перенос'}).click();
  const response=await started;
  expect(response.ok(),await response.text()).toBeTruthy();
  async function localIssue() {
    const reply=await page.request.get('/api/issues/SHOP-15');
    return reply.ok()?await reply.json() as {id:string;title:string}:null;
  }
  await expect.poll(async()=>(await localIssue())?.title).toBe('Пересчитать запас');
  const importedId=(await localIssue())!.id;
  async function rows(kind:string) {
    const reply=await page.request.get('/api/issues/SHOP-15/'+kind);
    expect(reply.ok()).toBeTruthy();
    return (await reply.json() as {items:unknown[]}).items;
  }
  await expect.poll(()=>rows('comments')).toMatchObject([{externalAuthor:{name:'Former warehouse planner'}}]);
  await expect.poll(()=>rows('worklogs')).toMatchObject([{seconds:90,externalAuthor:{name:'Former warehouse planner'}}]);
  expect(await rows('attachments')).toHaveLength(0);
  expect((await page.request.get('/api/issues/SHOP-16')).status()).toBe(404);
  await dialog.getByRole('button',{name:'Приостановить'}).click();
  await dialog.getByRole('button',{name:'Продолжить'}).click();
  // A resumed transfer rereads the source history first and refuses to disconnect until that short check ends.
  await expect(async()=>{
    await dialog.getByRole('button',{name:'Отключить',exact:true}).click({timeout:2000});
    await expect(dialog.getByText('Обмен отключён. Перенесённые задачи остаются в Taskcup.')).toBeVisible({timeout:2000});
  }).toPass({timeout:30_000});
  const source=await playwright.request.newContext({baseURL:'https://peer-fixture:9443',ignoreHTTPSErrors:true,
    extraHTTPHeaders:{authorization:'Basic '+Buffer.from('import@example.test:local-test-token').toString('base64')}});
  try {expect((await source.post('/fixture/edit')).ok()).toBeTruthy();}
  finally {await source.dispose();}
  expect((await localIssue())?.title).toBe('Пересчитать запас');
  await page.reload();
  await page.getByRole('button',{name:'SHOP · Отключено'}).click();
  await expect(dialog.getByLabel('Исходный проект')).toHaveValue('10000');
  await dialog.getByRole('button',{name:'Подключить снова'}).click();
  await expect.poll(localIssue,{timeout:60_000}).toMatchObject({id:importedId,title:'Проверить остаток после поставки'});
  const imported=await (await page.request.get('/api/issues/SHOP-15')).json() as {projectId:string};
  for (const language of ['en','ru'] as const) {
    await locale(language);
    await page.goto('/browse/SHOP-15');
    await page.getByRole('button',{name:language==='ru'?'История':'History',exact:true}).click();
    const history=page.getByText('Count winter stock',{exact:false}).first();
    await expect(history).toBeVisible();
    await captureScreen(page,'project-environment','issue',['light'],()=>history.scrollIntoViewIfNeeded(),language,{fullPage:false});
    await page.goto('/projects/'+imported.projectId+'/releases');
    await expect(page.getByText('Winter shipment',{exact:true}).first()).toBeVisible();
    await captureScreen(page,'project-environment','versions',['light'],undefined,language,{fullPage:false});
    await page.goto('/projects/'+imported.projectId+'/backlog');
    await expect(page.getByText('Dock inventory',{exact:false}).first()).toBeVisible();
    await captureScreen(page,'project-environment','backlog',['light'],undefined,language,{fullPage:false});
  }
});
