import type {ApiLimitDetails} from '../packages/shared/src';
import {expect, owner, signInOwner, test} from './fixtures';

test('a system administrator can reopen API limits and save an exception during a block',async ({page,baseURL})=>{
  const headers=await signInOwner(page.request,baseURL!);
  const path='/api/admin/api-limits';
  const policy=async ():Promise<ApiLimitDetails>=>{
    const result=await page.request.get(path);
    expect(result.status()).toBe(200);
    return result.json();
  };
  const profile=await (await page.request.get('/api/profile')).json();
  const localize=(language:string)=>page.request.patch('/api/profile',{
    headers,data:{name:owner.name,language,theme:profile.theme},
  });
  expect((await localize('ru')).status()).toBe(200);
  const previous=await policy();
  try {
    const limit={capacity:1,refillPerMinute:1};
    expect((await page.request.put(path,{headers,data:{
      version:previous.version,user:'blocked',burst:limit,exemptUserIds:[],userOverrides:{},
    }})).status()).toBe(200);
    await page.goto('/admin/api-limits');
    await expect(page.getByRole('heading',{name:'Лимиты API',exact:true})).toBeVisible();
    await page.reload();
    await expect(page.getByRole('heading',{name:'Лимиты API',exact:true})).toBeVisible();
    await page.getByRole('searchbox',{name:'Поиск пользователя'}).fill(owner.name);
    const picker=page.getByRole('combobox',{name:'Пользователь',exact:true});
    await expect(picker.getByRole('option',{name:owner.name,exact:true})).toHaveCount(1);
    await picker.selectOption({label:owner.name});
    await page.getByRole('button',{name:'Добавить исключение'}).click();
    await expect(page.getByRole('group',{name:owner.name,exact:true})).toBeVisible();
    await page.getByRole('button',{name:'Сохранить изменения'}).click();
    await expect.poll(async ()=>(await policy()).exemptUserIds).toContain(profile.id);
  } finally {
    const current=await policy();
    expect((await page.request.put(path,{headers,data:{
      version:current.version,user:previous.user,burst:previous.burst,
      exemptUserIds:previous.exemptUserIds,userOverrides:previous.userOverrides,
    }})).status()).toBe(200);
    expect((await localize(profile.language)).status()).toBe(200);
  }
});

test('an administrator can open the browser sign-in form and reset an exhausted IP limit',async ({browser,page,baseURL})=>{
  const headers=await signInOwner(page.request,baseURL!);
  const path='/api/admin/api-limits';
  const policy=async ():Promise<ApiLimitDetails>=>{
    const result=await page.request.get(path);
    expect(result.status()).toBe(200);
    return result.json();
  };
  const previous=await policy();
  const save=(version:number,ip:ApiLimitDetails['ip'])=>page.request.put(path,{headers,data:{version,ip}});
  const anonymous=await browser.newContext({baseURL});
  try {
    expect((await save(previous.version,{capacity:1,refillPerMinute:1})).status()).toBe(200);
    expect((await anonymous.request.get('/api/status')).status()).toBe(200);
    const login=await anonymous.newPage();
    const bootstrap=login.waitForResponse(response=>new URL(response.url()).pathname.endsWith('/auth/setup'));
    const limits:string[]=[];
    login.on('response',response=>{
      if (new URL(response.url()).pathname==='/api/profile' && response.status()===429)
        limits.push(response.headers()['ratelimit-reason'] ?? '');
    });
    await login.goto('/login');
    expect((await bootstrap).status()).toBe(200);
    await expect.poll(()=>limits).toContain('taskcup-ip-based');
    await login.getByLabel('Электронная почта',{exact:true}).fill(owner.email);
    await login.getByLabel('Пароль',{exact:true}).fill(owner.password);
    const signedIn=login.waitForResponse(response=>new URL(response.url()).pathname==='/api/auth/login' && response.status()===200);
    await login.getByRole('button',{name:'Войти',exact:true}).click();
    await signedIn;
    await login.goto('/admin/api-limits');
    await expect(login.getByRole('heading',{name:/Лимиты API|API limits/})).toBeVisible();
    await login.getByRole('group',{name:/IP address|IP-адрес|IP-based/}).getByRole('checkbox').uncheck();
    await login.getByRole('button',{name:/Сохранить изменения|Save changes/}).click();
    await expect.poll(async ()=>(await policy()).ip).toBeNull();
  } finally {
    await anonymous.close();
    const current=await policy();
    expect((await save(current.version,previous.ip)).status()).toBe(200);
  }
});
