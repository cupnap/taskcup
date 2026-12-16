import {expect,projectKey,signIn,test} from './fixtures';

test('source removal shows the remaining queues and offers the override only to managers in English and Russian',async({page,baseURL,administrator})=>{
  const headers=await signIn(page.request,administrator,baseURL!);
  const created=await page.request.post('/api/projects',{headers,data:{key:projectKey('DEPOT'),name:'Distribution'}});
  expect(created.status()).toBe(201);
  const {id}=await created.json();
  const directory='/projects/'+id+'/peer-sites';
  const site={id:'a4669ce8-cae4-4550-89a8-19aa20b9d1c5',name:'Warehouse',version:1,
    provider:'jira-cloud',baseUrl:'https://warehouse.example.test',enabled:true,available:true};
  const pending={relations:9,files:1,details:2,history:3};
  let canForce=false;
  let deleted=false;
  await page.route('**/api'+directory+'?**',route=>route.fulfill({json:{items:[site],nextCursor:null}}));
  await page.route('**/api'+directory+'/'+site.id+'/removal',route=>route.fulfill({json:{pending,canForce}}));
  await page.route('**/api'+directory+'/'+site.id+'?**',route=>{
    expect(route.request().method()).toBe('DELETE');
    expect(new URL(route.request().url()).searchParams.get('force')).toBe('true');
    deleted=true;
    return route.fulfill({status:204});
  });
  for (const language of ['en','ru']) {
    const profile=await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language,theme:'system'}});
    expect(profile.ok()).toBeTruthy();
    await page.goto('/projects/'+id+'/settings/peer-sites');
    const open=page.locator('[data-site-action="remove"]');
    const dialog=page.getByRole('dialog');
    const force=dialog.getByRole('button',{name:language==='en'?'Remove anyway':'Всё равно удалить',exact:true});
    for (canForce of [false,true]) {
      await open.click();
      await expect(dialog.getByText(language==='en'?'Links: 9 · Files: 1 · Details: 2 · History: 3':'Связи: 9 · Файлы: 1 · Детали: 2 · История: 3')).toBeVisible();
      if (canForce) {
        deleted=false;
        await force.click();
        await expect(dialog).toHaveCount(0);
        expect(deleted).toBe(true);
      } else {
        await expect(force).toHaveCount(0);
        await dialog.getByRole('button',{name:language==='en'?'Cancel':'Отмена',exact:true}).click();
      }
    }
  }
});
