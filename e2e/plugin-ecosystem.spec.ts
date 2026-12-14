import {saveEvidenceScreenshot} from './screenshots';
import {join} from 'node:path';
import type {FrameLocator,Locator,Page} from '@playwright/test';
import {expect,projectKey,signIn,test} from './fixtures';

const design='https://www.figma.com/design/FixtureDesignKey000001?node-id=43-2';
const recording='https://www.loom.com/share/00000000000040008000000000000001';
type Language='ru'|'en';

async function capture(page:Page,name:string,language:Language,focus?:Locator,frame?:FrameLocator) {
  for (const width of [1440,390]) {
    await page.setViewportSize({width,height:width===390?844:960});
    for (const theme of ['light','dark'] as const) {
      await page.emulateMedia({colorScheme:theme,reducedMotion:'reduce'});
      await expect(page.locator('html')).toHaveAttribute('lang',language);
      await page.evaluate(()=>document.fonts.ready);
      if (focus) await focus.evaluate(node=>node.scrollIntoView({block:'start'}));
      if (frame) await expect(frame.locator('html')).toHaveAttribute('data-theme',theme);
      await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
      expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await saveEvidenceScreenshot(page, ''+name+'-'+language+'-'+width+'-'+theme+'.png', {fullPage:!focus, animations:'disabled'});
    }
  }
  await page.setViewportSize({width:1440,height:960});
  await page.emulateMedia({colorScheme:'light'});
}

async function install(page:Page,archive:string,key=archive) {
  await page.goto('/admin/plugins');
  await page.getByTestId('plugin-install').click();
  await page.getByTestId('plugin-bundle').setInputFiles(join(process.env.EVIDENCE_DIR!,'packages',archive+'.zip'));
  await page.getByTestId('plugin-bundle-preview').click();
  await page.getByTestId('plugin-consent').click();
  await expect(page.getByTestId('plugin-row-'+key)).toBeVisible();
}

async function uninstall(page:Page,key:string,language:Language) {
  await page.goto('/admin/plugins');
  const row=page.getByTestId('plugin-row-'+key);
  await row.getByTestId('plugin-toggle').click();
  await expect(row.getByTestId('plugin-toggle')).toHaveText(language==='ru'?'Включить':'Enable');
  await row.getByTestId('plugin-remove').click();
  const confirm=language==='ru'?'Удалить':'Uninstall';
  await row.getByRole('group',{name:confirm}).getByRole('button',{name:confirm,exact:true}).click();
  await expect(row).toHaveCount(0);
}

function panel(page:Page,title:string) {
  return page.frameLocator('iframe[title="'+title+'"]').frameLocator('iframe');
}

test('Confluence, Figma and Loom work through the shared Pages, Designs and embed surfaces',
  {tag:'@fixture:plugin-ecosystem'},async ({page,baseURL,administrator})=>{
    test.setTimeout(240_000);
    const headers=await signIn(page.request,administrator,baseURL!);
    const language=async (value:Language)=>{
      const result=await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:value,theme:'system'}});
      expect(result.status()).toBe(200);
    };
    await language('ru');
    const created=await page.request.post('/api/projects',{headers,data:{key:projectKey('LINK'),name:'Координация поставок'}});
    expect(created.status()).toBe(201);
    const project=await created.json() as {id:string;key:string};
    const issue=await page.request.post('/api/projects/'+project.id+'/issues',{headers,data:{
      title:'Подготовить макет и инструкцию склада',description:recording,
    }});
    expect(issue.status()).toBe(201);
    const {key}=await issue.json() as {key:string};
    const browse='/browse/'+key;
    for (const archive of ['confluence','figma','loom']) await install(page,archive);

    await page.route('https://embed.figma.com/**',route=>route.fulfill({contentType:'text/html',body:'<p>Figma fixture</p>'}));
    await page.route('https://www.loom.com/**',route=>route.fulfill({contentType:'text/html',body:'<p>Loom fixture</p>'}));
    const readySearch='/api/query/search?'+new URLSearchParams({q:'key IN figma.design-status("ready")'});
    await test.step('a Figma link with no provider event returns HTTP 200 and empty status',async()=>{
      const cold=await page.request.post('/api/projects/'+project.id+'/issues',{headers,data:{title:'Макет без событий'}});
      expect(cold.status()).toBe(201);
      const {key:coldKey}=await cold.json() as {key:string};
      const coldDesign='https://www.figma.com/design/FixtureDesignKey000003?node-id=18-4';
      await page.goto('/browse/'+coldKey+'?plugin-figma='+encodeURIComponent(coldDesign));
      const coldPanel=panel(page,'Макеты Figma');
      await expect(coldPanel.getByLabel('Ссылка на макет Figma')).toHaveValue(coldDesign);
      await coldPanel.getByRole('button',{name:'Связать',exact:true}).click();
      await expect(coldPanel.getByText('Ожидает синхронизации',{exact:true})).toBeVisible();
      await expect.poll(async()=>{
        const report=await page.request.get(readySearch);
        return report.ok() ? [report.status(),(await report.json()).items] : [report.status()];
      }).toEqual([200,[]]);
    });
    await page.goto(browse+'?plugin-figma='+encodeURIComponent(design));
    const figma=panel(page,'Макеты Figma');
    await test.step('the remote slot relay has an opaque origin and the bridge reaches the Figma panel',async()=>{
      const wrapper=page.locator('iframe[title="Макеты Figma"]');
      await expect(wrapper).toHaveAttribute('sandbox','allow-scripts allow-forms allow-popups');
      expect(await wrapper.contentFrame().locator('body').evaluate(()=>window.origin)).toBe('null');
      await expect(figma.getByLabel('Ссылка на макет Figma')).toHaveValue(design);
    });
    const signal=await page.request.post('http://figma-e2e:3202/figma/events',{data:{
      event_type:'DEV_MODE_STATUS_UPDATE',passcode:'taskcup-figma-e2e-fixture',file_key:'FixtureDesignKey000001',
      node_id:'43:2',status:'READY_FOR_DEV',timestamp:new Date().toISOString(),webhook_id:'434',
    }});
    expect(signal.status()).toBe(200);
    await figma.getByRole('button',{name:'Связать',exact:true}).click();
    await expect(figma.getByText('Макет связан с задачей.')).toBeVisible();
    await expect.poll(async()=>{
      const result=await page.request.get(readySearch);
      return result.ok() && (await result.json()).items.some((item:{key:string})=>item.key===key);
    }).toBe(true);
    await page.goto(browse);
    await page.getByRole('tab',{name:'Макеты',exact:true}).click();
    await expect(figma.getByText('Готов к разработке', {exact:true})).toBeVisible();
    const load=page.getByRole('button',{name:'Загрузить встраивание',exact:true});
    await page.getByRole('tabpanel').getByRole('button',{name:'Загрузить встраивание',exact:true}).click();
    await expect(page.frameLocator('iframe[src="/api/links/embed-frame"]').frameLocator('iframe').getByText('Figma fixture')).toBeVisible();
    await capture(page,'figma-designs','ru',page.getByRole('tabpanel'),figma);
    await page.getByRole('tabpanel').getByRole('button',{name:'Скрыть встраивание',exact:true}).click();
    await page.getByRole('tab',{name:'Ссылки и страницы',exact:true}).click();

    const confluence=panel(page,'Страницы Confluence');
    await confluence.locator('#pat').fill('confluence_fixture_browser_'+project.key);
    await confluence.locator('#save-pat').click();
    await confluence.locator('#publish-label').click();
    await expect(confluence.locator('#space').locator('option[value="BOOK"]')).toBeAttached();
    await confluence.locator('#space').selectOption('BOOK');
    await confluence.locator('#title').fill('Инструкция по приёмке');
    await confluence.locator('#publish-button').click();
    await expect(confluence.getByText('Страница опубликована.')).toBeVisible();
    await confluence.getByRole('button',{name:'Добавить ссылку к задаче'}).click();
    await expect(page.getByRole('link',{name:'Инструкция по приёмке',exact:true})).toBeVisible();
    await confluence.getByRole('button',{name:'Инструкция по приёмке',exact:true}).click();
    await expect(confluence.locator('#preview-body')).toContainText(key);
    await confluence.locator('#close-preview').click();
    await confluence.locator('#page-key').fill('http://confluence-fixture:3220/confluence/display/BOOK/'
      +encodeURIComponent('Инструкция по приёмке').replaceAll('%20','+'));
    await confluence.locator('#view-page').click();
    await expect(confluence.locator('#preview-body')).toBeVisible();
    await expect(confluence.locator('#preview-body')).toContainText(key);
    await capture(page,'confluence-issue','ru',page.getByRole('heading',{name:'Страницы Confluence',exact:true}),confluence);

    const loom=panel(page,'Записи Loom');
    await expect(loom.getByRole('button',{name:'Подготовить запись'})).toBeEnabled();
    await load.click();
    await expect(page.frameLocator('iframe[src="/api/links/embed-frame"]').frameLocator('iframe').getByText('Loom fixture')).toBeVisible();
    await capture(page,'loom-embed','ru',page.locator('.issue-description'),loom);
    await page.goto('/projects/'+project.id+'/pages');
    const release=panel(page,'Публикация заметок в Confluence');
    await expect(release.locator('#account')).toBeVisible();
    const version=await page.request.post('/api/projects/'+project.id+'/versions',{headers,data:{name:'Обновление склада 3.2'}});
    expect(version.status()).toBe(201);
    const versionId=(await version.json()).id as string;
    await release.locator('#publish-label').click();
    await expect(release.locator('#version').locator('option[value="'+versionId+'"]')).toBeAttached();
    await release.locator('#version').selectOption(versionId);
    await expect(release.locator('#space').locator('option[value="BOOK"]')).toBeAttached();
    await release.locator('#space').selectOption('BOOK');
    await expect(release.locator('#notes')).not.toHaveValue('');
    await release.locator('#publish-button').click();
    await expect(release.getByText('Страница опубликована.')).toBeVisible();
    await release.getByRole('button',{name:'Добавить в страницы проекта'}).click();
    await expect(page.getByRole('link',{name:'Обновление склада 3.2',exact:true})).toBeVisible();
    await capture(page,'confluence-pages','ru',undefined,release);

    await language('en');
    await page.goto(browse);
    await expect(panel(page,'Confluence pages').locator('#account')).toBeVisible();
    await capture(page,'confluence-issue','en',page.getByRole('heading',{name:'Confluence pages',exact:true}),panel(page,'Confluence pages'));
    await expect(panel(page,'Loom recordings').getByRole('button',{name:'Prepare recorder'})).toBeEnabled();
    await page.getByRole('button',{name:'Load embed',exact:true}).click();
    await expect(page.frameLocator('iframe[src="/api/links/embed-frame"]').frameLocator('iframe').getByText('Loom fixture')).toBeVisible();
    await capture(page,'loom-embed','en',page.locator('.issue-description'),panel(page,'Loom recordings'));
    await page.getByRole('tab',{name:'Designs',exact:true}).click();
    await expect(panel(page,'Figma designs').getByText('Ready for dev',{exact:true})).toBeVisible();
    await capture(page,'figma-designs','en',page.getByRole('tabpanel'),panel(page,'Figma designs'));
    await page.goto('/projects/'+project.id+'/pages');
    await expect(panel(page,'Publish notes to Confluence').locator('#account')).toBeVisible();
    await capture(page,'confluence-pages','en',undefined,panel(page,'Publish notes to Confluence'));
    for (const archive of ['confluence','figma','loom']) await uninstall(page,archive,'en');
  });

test('connector packages lead to one OAuth administration screen and revoke access there',
  {tag:'@fixture:plugin-ecosystem'},async ({page,baseURL,administrator})=>{
    test.setTimeout(240_000);
    const headers=await signIn(page.request,administrator,baseURL!);
    const names=[['zapier','Zapier'],['make','Make'],['n8n','n8n'],['workato','Workato'],['power-automate','Power Automate']] as const;
    for (const [archive] of names) await install(page,archive,'connector-'+archive);
    for (const language of ['ru','en'] as const) {
      const updated=await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language,theme:'system'}});
      expect(updated.status()).toBe(200);
      for (const [archive,name] of names) {
        const title=language==='ru'?'Коннектор '+name:name+' connector';
        await page.goto('/admin/plugins');
        await page.getByRole('link',{name:title,exact:true}).click();
        const settings=panel(page,title).getByRole('button',{name:language==='ru'?'Открыть OAuth-приложения':'Open OAuth apps'});
        await expect(settings).toBeVisible();
        await capture(page,'connector-'+archive,language,undefined,panel(page,title));
        await settings.click();
        await expect(page).toHaveURL(/\/admin\/oauth\?section=apps$/);
      }
    }
    const created=await page.request.post('/api/oauth/clients',{headers,data:{
      name:'Сверка отправлений',redirectUris:['https://connector.example.test/callback'],scopes:['read','offline_access'],
      authMethod:'client_secret_basic',
    }});
    expect(created.status()).toBe(201);
    await page.goto('/admin/oauth?section=apps');
    const client=page.locator('article').filter({has:page.getByRole('heading',{name:'Сверка отправлений',exact:true})});
    await expect(client).toBeVisible();
    await capture(page,'oauth-apps','en');
    page.once('dialog',dialog=>dialog.accept());
    await client.getByRole('button',{name:'Revoke app access'}).click();
    await expect(client.getByRole('button',{name:'Enable',exact:true})).toBeVisible();
    await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}});
    await page.reload();
    await expect(client.getByRole('button',{name:'Включить',exact:true})).toBeVisible();
    await capture(page,'oauth-apps','ru');
    for (const [archive] of names) await uninstall(page,'connector-'+archive,'ru');
  });
