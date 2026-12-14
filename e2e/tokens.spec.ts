import {saveEvidenceScreenshot} from './screenshots';
import { type Page } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { expect, signIn, test, uniqueEmail, uniqueTag } from './fixtures';
import { captureScreen } from './screen-audit';

test.use({trace:'off',locale:'ru-RU'});

test('a delegated user administrator verifies before issuing a directory token', async ({page, browser, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const account = {name: 'Пример Читателя Каталога', email: uniqueEmail('directory-token'), password: 'Доступ-к-каталогу-729'};
  const invite = await page.request.post('/api/invites', {headers, data: {name: account.name, email: account.email}});
  expect(invite.status(), await invite.text()).toBe(201);
  const {url, userId} = await invite.json() as {url: string; userId: string};
  const group = await page.request.post('/api/permissions/directory/groups', {
    headers, data: {name: 'Администраторы каталога ' + uniqueTag()},
  });
  expect(group.status(), await group.text()).toBe(201);
  const {id} = await group.json() as {id: string};
  expect((await page.request.put('/api/permissions/directory/groups/' + id + '/members/' + userId, {headers})).status()).toBe(204);
  const grant = await page.request.put('/api/permissions/directory/global-grants/permission-directory.users.admin', {
    headers, data: {allUsers: false, groupIds: [id]},
  });
  expect(grant.status(), await grant.text()).toBe(200);

  const context = await browser.newContext({baseURL});
  try {
    const delegated = await context.newPage();
    const accepted = await delegated.request.post('/api/invites/accept', {headers, data: {
      token: new URL(url).searchParams.get('token'), password: account.password,
    }});
    expect(accepted.status(), await accepted.text()).toBe(204);
    await signIn(delegated.request, account, baseURL!);
    await delegated.goto('/profile/tokens');
    await delegated.getByRole('button', {name: 'Создать токен', exact: true}).click();
    await expect(delegated.getByLabel('Название', {exact: true})).toBeFocused();
    await expect(delegated.getByRole('checkbox', {name: 'Администрирование системы', exact: true})).toHaveCount(0);
    const scope = delegated.getByRole('checkbox', {name: 'Администрирование пользователей и ролей', exact: true});
    await scope.press('Space');
    await expect(scope).toBeChecked();
    await delegated.getByLabel('Название', {exact: true}).fill('Доступ к каталогу сотрудников');
    await captureScreen(delegated, 'review', 'directory-token');
    const issue = delegated.getByRole('button', {name: 'Выпустить токен', exact: true});
    await issue.click();
    const dialog = delegated.getByRole('dialog', {name: 'Подтвердите доступ к администрированию'});
    await dialog.getByLabel('Пароль', {exact: true}).fill(account.password);
    await dialog.getByRole('button', {name: 'Подтвердить вход', exact: true}).click();
    await expect(dialog).toHaveCount(0);
    await issue.click();
    await expect(delegated.getByLabel('Секрет токена', {exact: true})).toBeVisible();
    await expect(delegated.getByText('Доступ к каталогу сотрудников', {exact: true})).toBeVisible();
  } finally {
    await context.close();
    await page.request.delete('/api/permissions/directory/groups/' + id, {headers});
  }
});

function callProfile(baseURL: string, secret: string) {
  // The header goes over stdin. Process arguments and failure traces contain no bearer secret.
  const result = spawnSync('curl',['--silent','--show-error','--max-time','5','--header','@-','--write-out','\n%{http_code}',baseURL+'/api/profile'],{
    input:'Authorization: Bearer '+secret+'\n', encoding:'utf8',
  });
  expect(result.status).toBe(0);
  const split = result.stdout.lastIndexOf('\n');
  return {status:Number(result.stdout.slice(split+1)),body:JSON.parse(result.stdout.slice(0,split))};
}

async function capture(page: Page, screen: string) {
  for (const width of [1440,390]) {
    await page.setViewportSize({width,height:width===390 ? 844 : 960});
    for (const theme of ['light','dark'] as const) {
      await page.emulateMedia({colorScheme:theme,reducedMotion:'reduce'});
      await expect(page.locator('html')).toHaveAttribute('lang','ru');
      await page.evaluate(()=>document.fonts.ready);
      expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await saveEvidenceScreenshot(page, screen+'-ru-'+width+'-'+theme+'.png', {animations:'disabled'});
    }
  }
  await page.setViewportSize({width:1440,height:960});
  await page.emulateMedia({colorScheme:'light'});
}

test('profile token creation, curl from browser container, revocation and admin screens', async ({page,baseURL,administrator}) => {
  const headers = await signIn(page.request,administrator,baseURL!);
  await page.goto('/profile');
  await page.getByRole('link',{name:'API-токены',exact:true}).click();
  await page.getByRole('button',{name:'Создать токен',exact:true}).click();
  await page.getByLabel('Название',{exact:true}).fill('Сверка поставок');
  await page.getByRole('button',{name:'Выпустить токен',exact:true}).click();
  const secretField = page.getByLabel('Секрет токена',{exact:true});
  const secret = await secretField.inputValue();
  expect(/^trk_[A-Za-z0-9_-]+$/.test(secret)).toBe(true);
  const profile = callProfile(baseURL!,secret);
  expect(profile.status).toBe(200);
  expect(profile.body.name).toBe(administrator.name);
  await page.reload();
  await expect(secretField).toHaveCount(0);
  await expect(page.getByText('Сверка поставок',{exact:true})).toBeVisible();
  await capture(page,'tokens');
  page.on('dialog',dialog=>dialog.accept());
  await page.getByRole('button',{name:'Отозвать',exact:true}).first().click();
  await expect(page.getByText('Сверка поставок',{exact:true})).toHaveCount(0);
  const revoked = callProfile(baseURL!,secret);
  expect(revoked.status).toBe(401);
  expect(revoked.body.error.code).toBe('UNAUTHENTICATED');
  await page.goto('/admin/service-accounts');
  await page.getByRole('button',{name:'Создать учётку'}).click();
  const form = page.locator('form').filter({has:page.getByLabel('Название',{exact:true})});
  await form.getByLabel('Название',{exact:true}).fill('Интеграция склада');
  await form.getByRole('button',{name:'Создать учётку'}).click();
  await page.getByRole('button',{name:'Создать токен',exact:true}).click();
  await page.getByLabel('Название',{exact:true}).fill('Обмен статусами');
  await page.getByRole('button',{name:'Выпустить токен',exact:true}).click();
  const botSecret = await secretField.inputValue();
  expect(callProfile(baseURL!,botSecret).body.serviceAccount).toBe(true);
  await page.locator('#main').getByRole('link',{name:'Все API-токены'}).click();
  await expect(page.getByText('Обмен статусами',{exact:true})).toBeVisible();
  await capture(page,'admin-tokens');
  for (const [route,title,screen] of [
    ['/admin/service-accounts','Сервисные учётки','service-accounts'],
    ['/admin/audit','Журнал аудита','audit'],
    ['/api-reference','Справка API','api-reference'],
  ]) {
    await page.goto(route!);
    await expect(page.getByRole('heading',{name:title,exact:true}).first()).toBeVisible();
    if (screen==='service-accounts') await expect(page.getByText('Бот',{exact:true}).first()).toBeVisible();
    if (screen==='audit') await expect(page.getByRole('row').getByText('Успешно',{exact:true}).first()).toBeVisible();
    if (screen==='api-reference') await expect(page.getByRole('heading',{name:'Пример вызова'})).toBeVisible();
    await capture(page,screen!);
  }
  await page.goto('/admin/service-accounts');
  const integration = page.getByRole('row').filter({has:page.getByText('Интеграция склада',{exact:true})});
  await integration.getByRole('button',{name:'Отключить',exact:true}).click();
  await expect(integration.getByRole('button',{name:'Включить',exact:true})).toBeVisible();
  expect(callProfile(baseURL!,botSecret).status).toBe(401);
  try {
    expect((await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'en',theme:'dark'}})).status()).toBe(200);
    for (const [path,heading] of [['/profile/tokens','API tokens'],['/admin/service-accounts','Service accounts'],['/admin/audit','Audit log'],['/api-reference','API reference']]) {
      await page.goto(path!);
      await expect(page.locator('html')).toHaveAttribute('lang','en');
      await expect(page.getByRole('heading',{name:heading,exact:true}).first()).toBeVisible();
    }
  } finally {
    await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}});
  }
});

test.describe('admin integrations review', () => {
  test.use({locale:'en-US',timezoneId:'UTC'});

  test('audit shows named actions in Russian and English', async ({page,baseURL,administrator}) => {
    const headers = await signIn(page.request,administrator,baseURL!);
    const account = {name:'Интеграция склада'};
    expect((await page.request.post('/api/service-accounts',{headers,data:account})).status()).toBe(201);
    const issued = await page.request.post('/api/profile/tokens',{headers,data:{name:'Сверка поставок',scopes:['read']}});
    expect(issued.status()).toBe(201);
    const {id} = await issued.json() as {id:string};
    expect((await page.request.delete('/api/profile/tokens/'+id,{headers})).status()).toBe(204);
    await page.goto('/admin/audit');
    await expect(page.getByText('Создана сервисная учётка «Интеграция склада»',{exact:true}).first()).toBeVisible();
    await expect(page.getByText('Отозван токен «Сверка поставок»',{exact:true}).first()).toBeVisible();
    const profile = {name:administrator.name,language:'en',theme:'system'};
    try {
      expect((await page.request.patch('/api/profile',{headers,data:profile})).status()).toBe(200);
      await page.reload();
      await expect(page.getByText('Created service account “Интеграция склада”',{exact:true}).first()).toBeVisible();
      await expect(page.getByText('Revoked token “Сверка поставок”',{exact:true}).first()).toBeVisible();
      await expect(page.getByLabel('From',{exact:true})).toHaveAttribute('placeholder','MM/DD/YYYY');
    } finally {
      await page.request.patch('/api/profile',{headers,data:{...profile,language:'ru'}});
    }
  });

  test('Russian audit date filters follow the interface locale in en-US Chromium', async ({page,baseURL,administrator}) => {
    await signIn(page.request,administrator,baseURL!);
    await page.goto('/admin/audit');
    expect(await page.evaluate(()=>navigator.language)).toBe('en-US');
    const from = page.getByLabel('С даты',{exact:true});
    const to = page.getByLabel('По дату',{exact:true});
    await expect(from).toHaveAttribute('placeholder','ДД.ММ.ГГГГ');
    await expect(to).toHaveAttribute('placeholder','ДД.ММ.ГГГГ');
    await from.fill('31.02.2026');
    await page.getByRole('button',{name:'Применить'}).click();
    await expect(from).toHaveAttribute('aria-invalid','true');
    await expect(page.getByText('Используйте формат ДД.ММ.ГГГГ.',{exact:true})).toBeVisible();
    await from.fill('28.11.2026');
    await to.fill('29.11.2026');
    const filtered = page.waitForRequest(request=>{
      const url = new URL(request.url());
      return url.pathname==='/api/admin/audit' && url.searchParams.has('from') && url.searchParams.has('to');
    });
    await page.getByRole('button',{name:'Применить'}).click();
    const url = new URL((await filtered).url());
    expect(url.searchParams.get('from')).toBe('2026-11-28T00:00:00.000Z');
    expect(url.searchParams.get('to')).toBe('2026-11-29T23:59:59.999999Z');
    await page.getByRole('button',{name:'Сбросить'}).click();
    await expect(from).toHaveValue('');
    await expect(page.getByRole('row').getByText('Успешно',{exact:true}).first()).toBeVisible();
    await capture(page,'audit');
  });

  test('service account row has a bot icon and confirms the destructive button', async ({page,baseURL,administrator}) => {
    const headers = await signIn(page.request,administrator,baseURL!);
    const name = 'Дежурный бот склада';
    expect((await page.request.post('/api/service-accounts',{headers,data:{name}})).status()).toBe(201);
    await page.goto('/admin/service-accounts');
    await expect(page.getByRole('columnheader',{name:'Действия',exact:true})).toHaveCount(1);
    const row = page.getByRole('row').filter({has:page.getByText(name,{exact:true})});
    await expect(row.locator('.avatar svg')).toHaveCount(1);
    const disable = row.getByRole('button',{name:'Отключить',exact:true});
    await expect(disable).toHaveClass(/\bbtn\b.*\bdanger\b/);
    await capture(page,'service-accounts');
    page.once('dialog',async dialog=>{
      expect(dialog.message()).toContain(name);
      await dialog.dismiss();
    });
    await disable.click();
    await expect(disable).toBeVisible();
    page.once('dialog',dialog=>dialog.accept());
    await disable.click();
    await expect(row.getByRole('button',{name:'Включить',exact:true})).toBeVisible();
  });

  test('audit navigation has its own icon', async ({page,baseURL,administrator}) => {
    await signIn(page.request,administrator,baseURL!);
    await page.goto('/admin/audit');
    const nav = page.locator('.admin-nav');
    const audit = await nav.locator('a[href="/admin/audit"] svg path').getAttribute('d');
    const fields = await nav.locator('a[href="/admin/custom-fields"] svg path').getAttribute('d');
    expect(audit).toBeTruthy();
    expect(fields).toBeTruthy();
    expect(audit).not.toBe(fields);
  });
});
