import {test,expect,projectKey,signIn} from './fixtures';
import {captureScreen} from './screen-audit';

test('automation usage offers plan-free site and project limits in Russian and English',async({administrator,page,baseURL})=>{
  test.setTimeout(90_000);
  const headers=await signIn(page.request,administrator,baseURL!);
  await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}});
  const created=await page.request.post('/api/projects',{headers,data:{key:projectKey('CAP'),name:'Маршруты доставки'}});
  expect(created.status()).toBe(201);
  const {id}=await created.json() as {id:string};
  const site='/admin/automation';
  const project='/projects/'+id+'/settings/automation';
  const legacy=/Тариф|Сверх лимита|\b(?:free|standard|premium|enterprise|dc|overage|pricing|plan)\b/i;
  async function open(path:string,locale:'ru'|'en',screen:string){
    await page.goto(path);
    await page.getByRole('button',{name:locale==='ru'?'Использование':'Usage',exact:true}).press('Enter');
    const usage=page.locator('.automation-usage').filter({has:page.locator('.automation-usage-head')});
    await expect(usage).toBeVisible();
    await expect(usage).not.toContainText(legacy);
    const options=await usage.locator('option').evaluateAll(items=>items.map(item=>(item as HTMLOptionElement).value));
    expect(options.join(' ')).not.toMatch(legacy);
    for(const variant of Object.values(await captureScreen(page,'limits-refresh',screen,undefined,undefined,locale)))
      expect(variant.truncated).toEqual([]);
  }
  await open(site,'ru','site');
  const siteLimit=page.getByRole('spinbutton',{name:'Месячный лимит сайта'});
  await expect(siteLimit).toHaveValue('');
  try {
    const before=await (await page.request.get('/api'+site+'/usage')).json() as {version:number};
    expect((await page.request.put('/api'+site+'/limits',{headers,data:{monthlyLimit:8,version:before.version}})).status()).toBe(200);
    await siteLimit.fill('12');
    const stale=page.waitForResponse(reply=>reply.url().endsWith('/automation/limits')&&reply.status()===409);
    await siteLimit.press('Enter');
    await stale;
    const reload=page.getByRole('button',{name:'Перезагрузить настройки'});
    await expect(reload).toBeVisible();
    await reload.press('Enter');
    await expect(siteLimit).toHaveValue('8');
    await siteLimit.fill('12');
    await siteLimit.press('Enter');
    await expect(page.getByText('Изменения сохранены')).toBeVisible();
    const data=await (await page.request.get('/api'+site+'/usage')).json() as {monthlyLimit:number|null};
    expect(data.monthlyLimit).toBe(12);
  } finally {
    const data=await (await page.request.get('/api'+site+'/usage')).json() as {version:number};
    expect((await page.request.put('/api'+site+'/limits',{headers,data:{monthlyLimit:null,version:data.version}})).status()).toBe(200);
  }
  await open(project,'ru','project');
  const inherit=page.getByRole('checkbox',{name:'Использовать лимит по умолчанию'});
  await expect(inherit).toBeChecked();
  await inherit.press('Space');
  const projectLimit=page.getByRole('spinbutton',{name:'Месячный лимит проекта'});
  await projectLimit.fill('3');
  await projectLimit.press('Enter');
  await expect(page.getByText('Изменения сохранены')).toBeVisible();
  await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'en',theme:'system'}});
  await open(site,'en','site');
  await open(project,'en','project');
  await expect(page.getByRole('spinbutton',{name:'Project monthly limit'})).toHaveValue('3');
  const projectBase='/api/projects/'+id+'/automation';
  const current=await (await page.request.get(projectBase+'/usage')).json() as {version:number};
  expect((await page.request.put(projectBase+'/limits',{headers,data:{version:current.version,inherit:false,monthlyLimit:0}})).status()).toBe(200);
  for(const [locale,message] of [['en','Monthly execution limit reached'],['ru','Месячный лимит запусков исчерпан']] as const){
    await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:locale,theme:'system'}});
    await open(project,locale,'project-exhausted');
    await expect(page.locator('.automation-metrics dd').first()).toHaveText(message);
    await expect(page.getByRole('progressbar')).toHaveCount(0);
  }
});
