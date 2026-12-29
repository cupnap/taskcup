import {createHash,randomBytes} from 'node:crypto';
import {expect,signIn,test,uniqueTag} from './fixtures';
import {captureScreen} from './screen-audit';

test.use({trace:'off',locale:'ru-RU'});

test('a token is issued for separate project features instead of project administration',async({page,baseURL,administrator})=>{
  await signIn(page.request,administrator,baseURL!);
  await page.goto('/profile/tokens');
  await page.getByRole('button',{name:'Создать токен',exact:true}).click();
  const name='Помощник по выпускам '+uniqueTag();
  await page.getByLabel('Название',{exact:true}).fill(name);
  const features=page.getByRole('group',{name:'Отдельные функции проекта'});
  await expect(features.getByRole('checkbox')).toHaveCount(7);
  const versions=features.getByRole('checkbox',{name:'Версии',exact:true});
  await versions.press('Space');
  await expect(versions).toBeChecked();
  await captureScreen(page,'scopes','token-features');
  const administration=page.getByRole('checkbox',{name:'Управление проектами',exact:true});
  await administration.check();
  await expect(features.getByRole('checkbox',{name:'Доски',exact:true})).toBeChecked();
  await expect(features.getByRole('checkbox',{name:'Доски',exact:true})).toBeDisabled();
  await captureScreen(page,'scopes','token-administration');
  await administration.uncheck();
  await expect(features.getByRole('checkbox',{checked:true})).toHaveCount(1);
  await page.getByRole('button',{name:'Выпустить токен',exact:true}).click();
  await page.getByRole('button',{name:'Скрыть секрет',exact:true}).click();
  await expect(page.getByRole('row').filter({hasText:name})).toContainText('Чтение, Функции проекта: Версии');
  await captureScreen(page,'scopes','token-list');
});

test('a person narrows project administration to separate features on the consent screen',async({page,baseURL,administrator})=>{
  const headers=await signIn(page.request,administrator,baseURL!);
  const callback='https://client.example.test/callback';
  await page.goto('/profile/oauth/developer');
  await page.getByRole('button',{name:'Зарегистрировать приложение'}).click();
  const name='Сводка выпусков '+uniqueTag();
  await page.getByLabel('Название приложения').fill(name);
  await page.getByLabel('Адреса перенаправления').fill(callback);
  await page.getByRole('group',{name:'Отдельные функции проекта'}).getByLabel('Версии',{exact:true}).check();
  await captureScreen(page,'scopes','application');
  await page.getByRole('button',{name:'Отмена',exact:true}).click();

  const scope='read write project:admin system:admin offline_access';
  const registered=await page.request.post('/api/oauth/clients',{headers,data:{
    name,redirectUris:[callback],scopes:scope.split(' '),authMethod:'none',clientUri:null,distributed:false}});
  expect(registered.status(),await registered.text()).toBe(201);
  const {id}=await registered.json() as {id:string};
  const consent=(scopes:string)=>'/oauth/consent?'+new URLSearchParams({client_id:id,redirect_uri:callback,scope:scopes,response_type:'code',
    resource:new URL('/api',baseURL).href,code_challenge_method:'S256',
    code_challenge:createHash('sha256').update(randomBytes(32).toString('base64url')).digest('base64url')});
  await page.goto(consent(scope));
  const allow=page.getByRole('button',{name:'Разрешить доступ'});
  await expect(page.getByRole('radio',{name:'Всё управление проектами'})).toBeChecked();
  await expect(allow).toBeEnabled();
  await captureScreen(page,'scopes','consent-default');

  await page.getByRole('radio',{name:'Всё управление проектами'}).press('ArrowDown');
  await expect(page.getByRole('radio',{name:'Только отдельные функции'})).toBeChecked();
  await expect(allow).toBeDisabled();
  await expect(page.getByRole('status').filter({hasText:'Выберите хотя бы одну функцию'})).toBeVisible();
  await captureScreen(page,'scopes','consent-empty');
  await page.getByRole('group',{name:'Отдельные функции проекта'}).getByLabel('Версии',{exact:true}).check();
  await page.getByLabel('Управление настройками системы').uncheck();
  await captureScreen(page,'scopes','consent-narrowed');
  const decision=page.waitForRequest(request=>request.method()==='POST'&&request.url().endsWith('/api/oauth/consent/narrowed'));
  await page.route(callback+'**',route=>route.fulfill({body:'OK'}));
  await allow.click();
  expect((await decision).postDataJSON()).toMatchObject({scopes:['read','write','offline_access','project:releases']});

  await page.goto(consent('read'));
  await expect(allow).toBeEnabled();
  await expect(page.locator('main input')).toHaveCount(0);
  await captureScreen(page,'scopes','consent-read-only');

  const persian=await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'fa',theme:'system'}});
  expect(persian.status(),await persian.text()).toBe(200);
  await page.goto(consent(scope));
  await expect(page.locator('html')).toHaveAttribute('dir','rtl');
  await page.getByRole('radio').nth(1).check();
  await captureScreen(page,'scopes','consent-features',['light','dark'],undefined,'fa');
  await page.goto('/profile/tokens');
  await page.locator('main .btn.primary').click();
  await expect(page.getByRole('checkbox')).toHaveCount(12);
  await captureScreen(page,'scopes','token-features',['light','dark'],undefined,'fa');
});
