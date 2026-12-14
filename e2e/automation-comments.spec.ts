import {test,expect,projectKey,signIn} from './fixtures';
import {captureScreen} from './screen-audit';

test('comment action audience is configured and restored with the keyboard',async({page,baseURL,administrator})=>{
  const headers=await signIn(page.request,administrator,baseURL!);
  const profile=await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}});
  expect(profile.status(),await profile.text()).toBe(200);
  const project=await page.request.post('/api/projects',{headers,data:{key:projectKey('COM'),name:'Согласование поставок'}});
  expect(project.status(),await project.text()).toBe(201);
  const {id}=await project.json() as {id:string};

  await page.goto('/projects/'+id+'/settings/automation');
  await page.getByRole('button',{name:'Создать правило'}).press('Enter');
  await page.getByLabel('Название правила').fill('Сверить накладную');
  const events=await page.locator('.automation-checks label').allTextContents();
  expect(events.length).toBeGreaterThan(0);
  expect(events.map(label=>label.trim()).filter(label=>/^[a-z-]+(?:\.[a-z-]+)+$/.test(label))).toEqual([]);
  await page.getByLabel('Комментарий',{exact:true}).fill('Накладная проверена');
  const visibility=page.getByLabel('Видимость комментария');
  await expect(visibility).toHaveValue('inherit');
  await visibility.press('End');
  await visibility.press('ArrowUp');
  await expect(visibility).toHaveValue('role');
  const role=page.getByLabel('Роль проекта',{exact:true});
  await role.press('Home');
  await role.press('ArrowDown');
  await expect(role).toHaveValue('admin');
  const audit=await captureScreen(page,'automation','comment-audience',['light','dark'],async()=>{await visibility.scrollIntoViewIfNeeded();});
  for(const findings of Object.values(audit)) expect(findings.truncated).toEqual([]);

  const save=page.waitForResponse(response=>response.url().endsWith('/automation/rules')&&response.request().method()==='POST');
  await page.getByRole('button',{name:'Сохранить правило'}).click();
  const result=await save;
  expect(result.status(),await result.text()).toBe(201);
  expect(await result.json()).toMatchObject({steps:[{kind:'comment',visibility:{type:'role',id:'admin'}}]});
  await page.getByRole('button',{name:'Сверить накладную',exact:true}).click();
  await expect(visibility).toHaveValue('role');
  await expect(role).toHaveValue('admin');
});
