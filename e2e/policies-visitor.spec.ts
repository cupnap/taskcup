import {saveEvidenceScreenshot} from './screenshots';
import {test,expect,signInOwner,projectKey} from './fixtures';

test.use({actionTimeout:10_000});

test('visitors follow public project and filter links and can open the sign-in form',async ({page,request,baseURL})=>{
  test.setTimeout(120_000);
  const headers=await signInOwner(request,baseURL!);
  const key=projectKey('VIS');
  const title='Открытые рейсы';
  const project=await request.post('/api/projects',{headers,data:{name:title,key}});
  expect(project.status()).toBe(201);
  const {id}=await project.json() as {id:string};
  const config=await (await request.get('/api/admin/policies')).json();
  try {
    expect((await request.put('/api/admin/policies',{headers,data:{...config,anonymous:true}})).status()).toBe(200);
    const {scheme}=await (await request.get('/api/projects/'+id+'/permissions')).json() as {scheme:{id:string}};
    const copy=await (await request.post('/api/permissions/schemes',{headers,data:{name:'Публичные рейсы '+key,sourceId:scheme.id}})).json() as {id:string;version:number};
    expect((await request.patch('/api/permissions/schemes/'+copy.id,{headers,data:{version:copy.version,rules:{
      'project.view':['role:admin','anyone'],'issue.view':['role:admin','anyone'],
      'issue.create':['role:admin','anyone'],'issue.comment':['role:admin','anyone'],
    }}})).status()).toBe(200);
    expect((await request.put('/api/projects/'+id+'/permissions',{headers,data:{schemeId:copy.id}})).status()).toBe(200);
    expect((await request.post('/api/projects/'+id+'/issues',{headers,data:{title:'График движения грузовых поездов'}})).status()).toBe(201);
    expect((await request.put('/api/projects/'+id+'/classification',{headers,data:{classification:'public'}})).status()).toBe(200);
    const filter=await request.post('/api/query/filters',{headers,data:{name:'Расписание терминала',q:'project = '+key,share:{kind:'public',id}}});
    expect(filter.status()).toBe(201);
    const {id:filterId}=await filter.json() as {id:string};
    await page.goto('/search/filters/'+filterId);
    await expect(page.getByRole('heading',{name:'Расписание терминала'})).toBeVisible();
    await expect(page.getByText('График движения грузовых поездов',{exact:true})).toBeVisible();
    for (const colorScheme of ['light','dark'] as const) {
      await page.emulateMedia({colorScheme});
      for (const width of [390,1440]) {
        await page.setViewportSize({width,height:width===390?844:960});
        await page.goto('/projects');
        await expect(page.locator('main').getByText(title,{exact:true})).toBeVisible();
        await expect(page.getByRole('link',{name:'Войти',exact:true})).toBeVisible();
        expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        await saveEvidenceScreenshot(page, 'public-projects-ru-'+width+'-'+colorScheme+'.png', {animations:'disabled'});
        await page.goto('/projects/'+id+'/settings/classification');
        await expect(page.locator('.policy-panel > p').filter({hasText:/^Публичные$/})).toBeVisible();
        await page.getByText('Уровни конфиденциальности',{exact:true}).click();
        await expect(page.getByText('Строго конфиденциальные',{exact:true})).toBeVisible();
        await expect(page.getByRole('combobox')).toHaveCount(0);
        await expect(page.getByText('Действующие ограничения',{exact:true})).toHaveCount(0);
        expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        await saveEvidenceScreenshot(page, 'policies-reader-ru-'+width+'-'+colorScheme+'.png', {animations:'disabled'});
      }
    }
    await page.goto('/projects/'+id+'/issues');
    await page.getByRole('button',{name:'Создать задачу',exact:true}).click();
    const dialog = page.getByRole('dialog',{name:'Создать задачу'});
    await dialog.getByLabel('Заголовок',{exact:true}).fill('Уточнить расписание вагона');
    await dialog.getByRole('button',{name:'Создать задачу',exact:true}).click();
    await expect(page).toHaveURL(new RegExp('/browse/'+key+'-2$'),{timeout:30_000});
    await expect(page.getByText('Публичные',{exact:true})).toBeVisible();
    const comment = page.getByRole('textbox',{name:'Добавить комментарий',exact:true});
    await expect(comment).toHaveCount(0);
    await page.getByRole('button',{name:'Добавьте комментарий…',exact:true}).click();
    await expect(comment).toBeEditable();
    await comment.fill('Первая платформа открыта');
    await page.getByRole('button',{name:'Отправить',exact:true}).click();
    await expect(page.getByText('Первая платформа открыта',{exact:true})).toBeVisible({timeout:30_000});
    await page.getByRole('link',{name:'Войти',exact:true}).click();
    await expect(page.getByRole('link',{name:'Посмотреть открытые проекты'})).toBeVisible();
  } finally {
    const {version}=await (await request.get('/api/admin/policies')).json();
    expect((await request.put('/api/admin/policies',{headers,data:{...config,version}})).status()).toBe(200);
  }
});
