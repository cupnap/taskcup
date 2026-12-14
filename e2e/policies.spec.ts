import {saveEvidenceScreenshot} from './screenshots';
import {join} from 'node:path';
import {captureScreen} from './screen-audit';
import type {Page} from '@playwright/test';
import {expect,owner,projectKey,signInOwner,test,uniqueEmail} from './fixtures';

async function capture(page:Page,name:string) {
  await page.evaluate(()=>document.fonts.ready);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  await saveEvidenceScreenshot(page, name+'.png', {fullPage:true, animations:'disabled'});
}

test('administrators configure project coverage, network access, login requirements and guests',async ({page,baseURL})=>{
  test.setTimeout(180_000);
  const headers=await signInOwner(page.request,baseURL!);
  const errors:string[]=[];
  page.on('pageerror',error=>errors.push(error.message));
  const project=await page.request.post('/api/projects',{headers,data:{key:projectKey('PD'),name:'Архив договоров'}});
  expect(project.status()).toBe(201);
  const {id}=await project.json() as {id:string};
  const guest=await page.request.post('/api/invites',{headers,data:{email:uniqueEmail('consultant'),name:'Приглашённый Консультант'}});
  expect(guest.status()).toBe(201);
  const {userId}=await guest.json() as {userId:string};
  const config=await (await page.request.get('/api/admin/policies')).json();
  try {
    await page.goto('/admin/policies');
    await expect(page.getByRole('heading',{name:'Политики доступа и данных'})).toBeVisible();
    await page.getByRole('button',{name:'Добавить правило'}).click();
    await expect(page.getByLabel('Название правила')).toBeFocused();
    await expect(page.getByRole('checkbox',{name:'Доступ через MCP',exact:true})).toBeEnabled();
    await page.getByRole('button',{name:'Отмена'}).click();
    await page.getByRole('button',{name:'Добавить правило'}).focus();
    await page.keyboard.press('Enter');
    await page.getByLabel('Название правила').fill('Конфиденциальные договоры');
    await page.getByLabel('Экспорт задач').check();
    await page.getByLabel('Конфиденциальные', {exact:true}).check();
    await page.getByRole('button',{name:'Сохранить правило'}).click();
    await expect(page.getByRole('button',{name:'Конфиденциальные договоры'})).toBeVisible();
    await page.goto('/projects/'+id+'/settings/classification');
    await page.getByLabel('Уровень конфиденциальности').selectOption('confidential');
    await page.getByRole('button',{name:'Сохранить изменения'}).click();
    await expect(page.getByText('Экспорт задач',{exact:true})).toBeVisible();
    await page.goto('/admin/policies?section=guests');
    await page.getByLabel('Пользователь',{exact:true}).selectOption(userId);
    await page.getByLabel('Доступный проект',{exact:true}).selectOption(id);
    await page.getByRole('button',{name:'Сохранить изменения'}).click();
    await expect(page.getByRole('status')).toContainText('Изменения сохранены');
    await page.goto('/admin/policies?section=authentication');
    await page.getByRole('button',{name:'Добавить правило'}).click();
    await page.getByLabel('Название правила').fill('Доступ консультантов');
    await page.getByLabel('Запретить личные API-токены').check();
    await page.getByRole('button',{name:'Сохранить правило'}).click();
    await expect(page.getByRole('button',{name:'Доступ консультантов'})).toBeVisible();
    await page.goto('/admin/policies?section=network');
    const ips=page.getByLabel('Разрешённые IP-адреса и сети');
    await ips.fill('192.0.2.2/32');
    await page.getByRole('button',{name:'Сохранить изменения'}).click();
    await expect(page.getByRole('alert')).toContainText('Добавьте IP-адрес или сеть текущего подключения');
    await ips.fill('');
    const domains=page.getByLabel('Разрешённые исходящие домены');
    await domains.fill('docs.example.test\nsvn.example.test');
    await page.getByRole('button',{name:'Сохранить изменения'}).click();
    await expect(page.getByRole('status')).toContainText('Изменения сохранены');
    await page.reload();
    await expect(domains).toHaveValue('docs.example.test\nsvn.example.test');
    for (const theme of ['light','dark']) {
      expect((await page.request.patch('/api/profile',{headers,data:{name:owner.name,language:'ru',theme}})).status()).toBe(200);
      for (const width of [1440,390]) {
        await page.setViewportSize({width,height:width===390?844:960});
        const suffix='-ru-'+String(width)+'-'+theme;
        for (const [section,wait] of [['data','Конфиденциальные договоры'],['authentication','Доступ консультантов']] as const) {
          await page.goto('/admin/policies?section='+section);
          const rule=page.getByRole('button',{name:wait});
          await expect(rule).toBeVisible();
          await capture(page,'policies-'+section+suffix);
          await rule.click();
          await expect(page.getByLabel('Название правила')).toHaveValue(wait);
          await capture(page,'policies-'+section+'-edit'+suffix);
        }
        await page.goto('/admin/policies?section=network');
        await expect(page.getByLabel('Разрешённые IP-адреса и сети')).toBeVisible();
        await capture(page,'policies-network'+suffix);
        await page.goto('/admin/policies?section=guests');
        await page.getByLabel('Пользователь',{exact:true}).selectOption(userId);
        await expect(page.getByLabel('Доступный проект',{exact:true})).toHaveValue(id);
        await capture(page,'policies-guests'+suffix);
        await page.goto('/projects/'+id+'/settings/classification');
        // The administration sidebar also links the export page under the same name.
        await expect(page.getByRole('main').getByText('Экспорт задач',{exact:true})).toBeVisible();
        await capture(page,'policies-classification'+suffix);
      }
    }
    expect((await page.request.patch('/api/profile',{headers,data:{name:owner.name,language:'en',theme:'light'}})).status()).toBe(200);
    await page.goto('/admin/policies');
    await expect(page.getByRole('heading',{name:'Access and data policies'})).toBeVisible();
    expect(errors).toEqual([]);
  } finally {
    const {version}=await (await page.request.get('/api/admin/policies')).json();
    await page.request.put('/api/admin/policies',{headers,data:{...config,version}});
    await page.request.patch('/api/profile',{headers,data:{name:owner.name,language:'ru',theme:'system'}});
  }
});

test('CSV links explain project export restrictions in issue lists and mixed search results', async ({page, baseURL}) => {
  const headers = await signInOwner(page.request, baseURL!);
  const api = page.request;
  const config = await (await api.get('/api/admin/policies')).json();
  const projects: {id: string; key: string}[] = [];
  try {
    for (const name of ['Финансы', 'Логистика']) {
      const result = await api.post('/api/projects', {headers, data: {key: projectKey('EX'), name}});
      expect(result.status()).toBe(201);
      const project = await result.json() as {id: string; key: string};
      projects.push(project);
      const issue = await api.post('/api/projects/' + project.id + '/issues',
        {headers, data: {title: name === 'Финансы' ? 'Утвердить смету' : 'Рассчитать маршрут'}});
      expect(issue.status()).toBe(201);
    }
    const [blocked, open] = projects;
    const rule = {name: 'Финансы', blocks: ['export'], projectIds: [blocked!.id], exceptProjectIds: [], classifications: []};
    expect((await api.put('/api/admin/policies', {headers, data: {...config, dataRules: [rule]}})).status()).toBe(200);
    const query = 'project IN (' + blocked!.key + ',' + open!.key + ')';
    const mixed = '/search?' + new URLSearchParams({q: query});
    for (const theme of ['light', 'dark']) {
      expect((await api.patch('/api/profile', {headers, data: {name: owner.name, language: 'ru', theme}})).status()).toBe(200);
      for (const width of [1440, 390]) {
        await page.setViewportSize({width, height: width === 390 ? 844 : 960});
        await page.goto(mixed);
        await expect(page.getByText('В CSV войдут только задачи проектов, где разрешён экспорт.')).toBeVisible();
        await expect(page.getByRole('link', {name: 'Скачать CSV'})).toBeVisible();
        await capture(page, 'policies-export-mixed-ru-' + width + '-' + theme);
        await page.goto('/projects/' + blocked!.id + '/issues');
        await expect(page.getByText('Политика данных запрещает экспорт этих задач.')).toBeVisible();
        await expect(page.getByRole('link', {name: 'Скачать CSV'})).toHaveCount(0);
        await capture(page, 'policies-export-blocked-ru-' + width + '-' + theme);
      }
    }
  } finally {
    const {version} = await (await api.get('/api/admin/policies')).json();
    await api.put('/api/admin/policies', {headers, data: {...config, version}});
    await api.patch('/api/profile', {headers, data: {name: owner.name, language: 'ru', theme: 'system'}});
  }
});

test('administration shows the emergency access banner on unrelated settings pages',async ({page,baseURL})=>{
  const headers=await signInOwner(page.request,baseURL!);
  await page.route('**/api/admin/policies/network-status',route=>route.fulfill({json:{bypassed:true}}));
  try {
    for (const theme of ['light','dark']) {
      expect((await page.request.patch('/api/profile',{headers,data:{name:owner.name,language:'ru',theme}})).status()).toBe(200);
      for (const width of [1440,390]) {
        await page.setViewportSize({width,height:width===390?844:960});
        await page.goto('/admin/users');
        const warning=page.getByRole('alert').filter({hasText:'Включён аварийный доступ'});
        await expect(warning).toBeVisible();
        await expect(warning.getByRole('link')).toHaveAttribute('href','/admin/policies?section=network');
        await capture(page,'policies-recovery-ru-'+width+'-'+theme);
      }
    }
  } finally {
    await page.request.patch('/api/profile',{headers,data:{name:owner.name,language:'ru',theme:'system'}});
  }
});

test('MCP settings enable tool groups, restrict client domains and recover from a concurrent edit',async ({page,baseURL})=>{
  const headers=await signInOwner(page.request,baseURL!);
  const endpoint='/api/admin/mcp';
  const original=await (await page.request.get(endpoint)).json();
  try {
    await page.goto('/admin/policies');
    const navigation=page.getByRole('link',{name:'MCP-сервер',exact:true});
    await expect(navigation).toBeVisible();
    await navigation.click();
    await expect(page).toHaveURL(/\/admin\/mcp$/);
    const server=page.getByLabel('Адрес MCP-сервера');
    await expect(server).toHaveValue(new URL('/mcp',baseURL).href);
    const copy=page.getByRole('button',{name:'Скопировать адрес'});
    await copy.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('button',{name:'Скопировано'})).toBeVisible();
    const guide=page.getByText('Как подключить клиент',{exact:true});
    await guide.focus();
    await page.keyboard.press('Enter');
    for(const name of ['Claude','ChatGPT','Cursor','VS Code']) await expect(page.getByText(name,{exact:true})).toBeVisible();
    await captureScreen(page,'outbound-policy','connection');
    await guide.click();
    const origins=page.getByLabel('Доверенные адреса регистрации');
    await expect(origins).toHaveValue(/https:\/\/claude\.ai/);
    const remove=page.getByRole('checkbox',{name:'Удаление',exact:true});
    const manage=page.getByRole('checkbox',{name:'Управление',exact:true});
    await expect(remove).not.toBeChecked();
    await expect(manage).not.toBeChecked();
    await expect(page.getByRole('checkbox',{name:'Поиск',exact:true})).toBeChecked();
    const domains=page.getByLabel('Разрешённые домены клиентов');
    const save=page.getByRole('button',{name:'Сохранить изменения'});
    await domains.fill('https://model.example.test/путь');
    await save.click();
    await expect(domains).toBeFocused();
    await expect(domains).toHaveAttribute('aria-invalid','true');
    await domains.fill('AI.EXAMPLE.TEST\nportal.example.test');
    await origins.fill('https://registration.example.test/callback');
    await save.click();
    await expect(origins).toBeFocused();
    await expect(origins).toHaveAttribute('aria-invalid','true');
    await origins.fill('https://registration.example.test\nhttp://127.0.0.1:*');
    await remove.focus();
    await page.keyboard.press('Space');
    await page.getByRole('checkbox',{name:'Разрешить API-токены Taskcup'}).uncheck();
    await save.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('status')).toContainText('Изменения сохранены');
    await page.reload();
    await expect(domains).toHaveValue('ai.example.test\nportal.example.test');
    await expect(remove).toBeChecked();
    await expect(origins).toHaveValue('https://registration.example.test\nhttp://127.0.0.1:*');
    await expect(page.getByRole('checkbox',{name:'Разрешить API-токены Taskcup'})).not.toBeChecked();
    await captureScreen(page,'outbound-policy','settings');
    const tools=await page.request.get(endpoint+'/tools');
    expect(tools.ok()).toBe(true);
    const catalog=await tools.json() as {items:{name:string;group:string}[]};
    expect(catalog.items.length).toBeGreaterThan(5);
    const messages=(await import(join(__dirname,'../apps/web/src/modules/mcp/messages.ts'))).default as Record<string,[string,string]>;
    for (const {name} of catalog.items) {
      const labels=messages['tool.'+name];
      expect(labels?.[0],name).toBeTruthy();
      expect(labels?.[1],name).toBeTruthy();
    }
    const catalogToggle=page.getByText('Инструменты по группам',{exact:true});
    await catalogToggle.focus();
    await page.keyboard.press('Enter');
    await page.getByLabel('Группа инструментов',{exact:true}).selectOption('search');
    await expect(page.getByText('Найти задачи по TQL',{exact:true})).toBeVisible();
    await expect(page.getByText('searchIssuesUsingTql',{exact:true})).toBeVisible();
    await captureScreen(page,'mcp','tools');
    const current=await (await page.request.get(endpoint)).json();
    expect((await page.request.put(endpoint,{headers,data:{...current,groups:['search']}})).status()).toBe(200);
    await manage.check();
    await save.click();
    await expect(page.getByRole('alert')).toBeVisible();
    await page.getByRole('button',{name:'Загрузить текущие настройки'}).click();
    await expect(manage).not.toBeChecked();
    await expect(remove).not.toBeChecked();
    expect((await page.request.patch('/api/profile',{headers,data:{name:owner.name,language:'en',theme:'system'}})).status()).toBe(200);
    await page.reload();
    await expect(page.getByRole('heading',{name:'MCP server',exact:true})).toBeVisible();
    await expect(page.getByLabel('Allowed client domains')).toBeVisible();
    await page.getByText('Tools by group',{exact:true}).click();
    await page.getByLabel('Tool group',{exact:true}).selectOption('search');
    await expect(page.getByText('Search issues with TQL',{exact:true})).toBeVisible();
  } finally {
    const current=await (await page.request.get(endpoint)).json();
    if (current.version) await page.request.put(endpoint,{headers,data:{...original,version:current.version}});
    await page.request.patch('/api/profile',{headers,data:{name:owner.name,language:'ru',theme:'system'}});
  }
});
