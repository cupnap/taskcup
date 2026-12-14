import {createHmac,randomUUID} from 'node:crypto';
import type {Page} from '@playwright/test';
import {expect, projectKey, signIn, test} from './fixtures';
import {captureScreen} from './screen-audit';

test.use({locale:'ru-RU',trace:'off'});

async function capture(page:Page,name:string) {
  const findings=await captureScreen(page,'chat',name);
  for (const {truncated,nativeControls} of Object.values(findings)) {
    expect(truncated).toEqual([]);
    expect(nativeControls).toEqual([]);
  }
}

test('chat applications in administration and personal and project settings',async ({page,baseURL,administrator})=>{
  const headers=await signIn(page.request,administrator,baseURL!);
  async function language(value:'ru'|'en') {
    expect((await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:value,theme:'system'}})).status()).toBe(200);
  }
  await language('ru');
  const project=await page.request.post('/api/projects',{
    headers,data:{key:projectKey('CH'),name:'Сверка поставок'},
  });
  expect(project.status()).toBe(201);
  const {id,key}=await project.json() as {id:string;key:string};

  await page.goto('/admin/chat');
  await expect(page.getByRole('heading',{name:'Slack и Microsoft Teams',exact:true})).toBeVisible();
  const add=page.getByRole('button',{name:'Добавить приложение',exact:true});
  await add.focus();
  await page.keyboard.press('Enter');
  let dialog=page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('Название', {exact:true})).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(add).toBeFocused();
  await add.click();
  dialog=page.getByRole('dialog');
  await dialog.getByLabel('Название',{exact:true}).fill('Инженерная команда');
  await dialog.getByLabel('Приложение',{exact:true}).selectOption('teams');
  await dialog.getByLabel('Идентификатор приложения',{exact:true}).fill(randomUUID());
  await dialog.getByLabel('Идентификатор каталога',{exact:true}).fill(randomUUID());
  const secret='test-secret-'+randomUUID();
  await dialog.getByLabel('Секрет клиента',{exact:true}).fill(secret);
  await capture(page,'installation-form');
  await dialog.getByRole('button',{name:'Сохранить изменения',exact:true}).click();
  await expect(dialog).toHaveCount(0);
  await expect(add).toBeFocused();
  await expect(page.getByText('Инженерная команда',{exact:true})).toBeVisible();
  await expect(page.getByText(secret,{exact:true})).toHaveCount(0);
  await capture(page,'applications');
  await page.getByRole('button',{name:'Настройка приложения «Инженерная команда»'}).click();
  await expect(page.getByLabel('Адрес сообщений бота',{exact:true})).toHaveValue(/\/api\/chat\/teams\//);
  await capture(page,'teams-setup');
  await page.keyboard.press('Escape');

  await page.goto('/projects/'+id+'/settings/chat');
  await expect(page.getByRole('heading',{name:'Уведомления в чатах',exact:true})).toBeVisible();
  await expect(page.getByText('/taskcup channel '+key,{exact:true})).toBeVisible();
  await expect(page.getByLabel('Настройки проекта').getByRole('link',{name:'Slack и Microsoft Teams',exact:true})).toHaveAttribute('aria-current','page');
  await capture(page,'project-empty');

  await page.goto('/profile');
  await page.getByRole('link',{name:'Связанные чаты',exact:true}).click();
  await expect(page).toHaveURL(/\/profile\/chat$/);
  await expect(page.getByText('/taskcup link',{exact:true})).toBeVisible();
  await page.getByLabel('Одноразовый код',{exact:true}).fill('a'.repeat(32));
  await page.getByRole('button',{name:'Связать учётную запись',exact:true}).click();
  await expect(page.getByRole('alert')).toHaveText('Код привязки не найден или срок его действия истёк.');
  await page.getByLabel('Одноразовый код',{exact:true}).clear();
  await capture(page,'personal');

  await language('en');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang','en');
  await expect(page.getByRole('heading',{name:'Connected chats',exact:true})).toBeVisible();
});

test('a signed Slack conversation connects an account, enables security alerts and configures a TQL subscription and automation',
  {tag:'@fixture:slack-fixture'},async ({page,baseURL,administrator})=>{
  const headers=await signIn(page.request,administrator,baseURL!);
  expect((await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}})).status()).toBe(200);
  const project=await page.request.post('/api/projects',{headers,data:{key:projectKey('CS'),name:'Сверка поставок'}});
  expect(project.status()).toBe(201);
  const {id,key}=await project.json() as {id:string;key:string};
  const signingSecret='test-signing-'+randomUUID();
  await page.goto('/admin/chat');
  await page.getByRole('button',{name:'Добавить приложение',exact:true}).click();
  const installation=page.getByRole('dialog');
  await installation.getByLabel('Название',{exact:true}).fill('Координация поставок');
  await installation.getByLabel('Идентификатор приложения',{exact:true}).fill('A123ABC456');
  await installation.getByLabel('Идентификатор клиента',{exact:true}).fill('12345.67890');
  await installation.getByLabel('Секрет клиента',{exact:true}).fill('slack-test-oauth-secret');
  await installation.getByLabel('Секрет подписи',{exact:true}).fill(signingSecret);
  await capture(page,'slack-installation');
  const created=page.waitForResponse(reply=>reply.url().endsWith('/api/admin/chat/installations')&&reply.request().method()==='POST');
  await installation.getByRole('button',{name:'Сохранить изменения',exact:true}).click();
  const app=await created;
  expect(app.status(),await app.text()).toBe(201);
  await expect(installation).toHaveCount(0);
  const {id:appId}=await app.json() as {id:string};
  const oauth=await page.request.post('/api/admin/chat/installations/'+appId+'/slack/oauth',{headers,data:{}});
  expect(oauth.status(),await oauth.text()).toBe(200);
  const {url}=await oauth.json() as {url:string};
  const {searchParams}=new URL(url);
  const callback=new URL(searchParams.get('redirect_uri')!);
  expect(callback.origin).toBe(baseURL);
  callback.search=new URLSearchParams({state:searchParams.get('state')!,code:'e2e-install'}).toString();
  const authorized=await page.request.get(callback.href,{maxRedirects:0});
  expect(authorized.status(),await authorized.text()).toBe(303);
  expect(authorized.headers().location).toBe('/admin/chat?slack=connected');
  await page.goto('/admin/chat?slack=connected');
  await page.getByRole('button',{name:'Настройка приложения «Координация поставок»'}).click();
  await expect(page.getByLabel('Адрес команд Slack',{exact:true})).toHaveValue(/\/commands$/);
  await page.setViewportSize({width:390,height:844});
  await expect(page.getByRole('button',{name:'Повторить установку',exact:true})).toBeInViewport({ratio:1});
  await capture(page,'slack-setup');
  await page.keyboard.press('Escape');

  async function signedSlack(route:'commands'|'events',data:string,contentType:string) {
    const stamp=String(Math.floor(Date.now()/1000));
    const signature='v0='+createHmac('sha256',signingSecret).update('v0:'+stamp+':'+data).digest('hex');
    const reply=await page.request.post('/api/chat/slack/'+appId+'/'+route,{
      headers:{'content-type':contentType,'x-slack-signature':signature,'x-slack-request-timestamp':stamp},
      data,
    });
    expect(reply.status(),await reply.text()).toBe(200);
    return reply;
  }

  async function command(channel:string,text:string) {
    const data=new URLSearchParams({
      team_id:'T123ABC456',channel_id:channel,user_id:'U123ABC456',command:'/taskcup',text,
      api_app_id:'A123ABC456',trigger_id:randomUUID(),
    }).toString();
    const reply=await signedSlack('commands',data,'application/x-www-form-urlencoded');
    return (await reply.json() as {text:string}).text;
  }

  const proof=await command('D123ABC456','link');
  const code=proof.match(/[A-Za-z0-9_-]{32}$/)?.[0];
  expect(code).toBeDefined();
  await page.goto('/profile/chat');
  await page.getByLabel('Одноразовый код',{exact:true}).fill(code!);
  await page.getByRole('button',{name:'Связать учётную запись',exact:true}).click();
  await expect(page.getByText('Координация поставок',{exact:true})).toBeVisible();
  const alerts=page.getByLabel('Оповещения безопасности',{exact:true});
  const enabled=page.waitForResponse(reply=>reply.url().includes('/api/chat/links/')&&reply.request().method()==='PUT');
  await alerts.check();
  expect((await enabled).status()).toBe(200);
  await page.reload();
  await expect(alerts).toBeChecked();
  await capture(page,'personal-linked');

  expect(await command('C123QA44','channel '+key)).toContain('Канал добавлен');
  await page.goto('/projects/'+id+'/settings/chat');
  await page.getByRole('button',{name:'Добавить подписку',exact:true}).click();
  const form=page.getByRole('dialog');
  const channel=form.getByLabel('Канал',{exact:true});
  await channel.selectOption({label:'сверка-поставок · Координация поставок'});
  const query=form.getByLabel('Запрос TQL',{exact:true});
  await query.fill('labels IN (warehouse)');
  await form.getByLabel('Добавлен комментарий',{exact:true}).check();
  await expect(form.getByText('Сообщения увидят все участники канала.',{exact:true})).toBeVisible();
  const consent=form.getByRole('checkbox',{name:'Подтверждаю отправку в этот канал',exact:true});
  const save=form.getByRole('button',{name:'Сохранить изменения',exact:true});
  await expect(consent).not.toBeChecked();
  await expect(save).toBeDisabled();
  await capture(page,'subscription-form');
  await consent.focus();
  await page.keyboard.press('Space');
  await expect(consent).toBeChecked();
  const subscribed=page.waitForResponse(reply=>reply.url().endsWith('/chat/subscriptions')&&reply.request().method()==='POST');
  await save.click();
  const subscription=await subscribed;
  expect(subscription.status(),await subscription.text()).toBe(201);
  await expect(form).toHaveCount(0);
  await expect(page.getByText('labels IN (warehouse)',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Изменить подписку канала «сверка-поставок»',exact:true}).click();
  await form.getByLabel('Задача обновлена',{exact:true}).check();
  await form.getByRole('button',{name:'Сохранить изменения',exact:true}).click();
  await expect(page.getByText(/Задача обновлена, Добавлен комментарий/)).toBeVisible();
  await capture(page,'project-subscriptions');

  await page.goto('/projects/'+id+'/settings/automation');
  await page.getByRole('button',{name:'Создать правило',exact:true}).click();
  await page.getByLabel('Название правила',{exact:true}).fill('Сверка ночной смены');
  await page.getByLabel('Тип шага',{exact:true}).selectOption({label:'Отправить сообщение в Slack или Teams'});
  await page.getByLabel('Канал',{exact:true}).selectOption({label:'сверка-поставок · Координация поставок'});
  const text='Готов план сверки остатков на ночную смену';
  await page.getByLabel('Сообщение',{exact:true}).fill(text);
  await capture(page,'automation-action');
  await page.getByRole('button',{name:'Сохранить правило',exact:true}).click();
  await page.getByRole('button',{name:'Сверка ночной смены',exact:true}).click();
  await expect(page.getByLabel('Тип шага',{exact:true})).toHaveValue('chat.send');
  await expect(page.getByLabel('Сообщение',{exact:true})).toHaveValue(text);

  await page.goto('/projects/'+id+'/settings/chat');
  await page.getByRole('button',{name:'Удалить подписку канала «сверка-поставок»',exact:true}).click();
  await form.getByRole('button',{name:'Удалить подписку',exact:true}).click();
  await expect(page.getByText('Каналы пока не получают уведомления',{exact:true})).toBeVisible();

  await signedSlack('events',JSON.stringify({
    type:'event_callback',team_id:'T123ABC456',api_app_id:'A123ABC456',
    event:{type:'app_uninstalled'},event_id:'Ev'+randomUUID().replaceAll('-',''),
    event_time:Math.floor(Date.now()/1000),
  }),'application/json');
  await page.goto('/admin/chat');
  await expect(page.getByText('Отключено, переустановите',{exact:true})).toBeVisible();
  await capture(page,'slack-disabled');
  await page.getByRole('button',{name:'Настройка приложения «Координация поставок»',exact:true}).click();
  await expect(page.getByRole('dialog').getByRole('button',{name:'Повторить установку',exact:true})).toBeVisible();
  await capture(page,'slack-reinstall');
});

test('the chat delivery journal warns about duplicates before retrying an unconfirmed Teams delivery',async ({page,baseURL,administrator})=>{
  const headers=await signIn(page.request,administrator,baseURL!);
  expect((await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}})).status()).toBe(200);
  const id=randomUUID(),cancelledId=randomUUID();
  let retries=0;
  await page.route(/\/api\/admin\/chat\/deliveries\?/,route=>route.fulfill({json:{items:[
    {id,provider:'teams',state:retries?'queued':'uncertain',createdAt:'2026-11-29T08:27:00.000Z',attempts:1,retryable:!retries},
    {id:cancelledId,provider:'slack',state:'cancelled',createdAt:'2026-11-29T08:25:00.000Z',attempts:1,retryable:false},
  ],nextCursor:null}}));
  await page.route('**/api/admin/chat/deliveries/'+id+'/retry',async route=>{
    expect(route.request().method()).toBe('POST');
    expect(route.request().postDataJSON()).toEqual({allowDuplicate:true});
    retries++;
    await route.fulfill({status:204});
  });
  await page.goto('/admin/chat');
  await page.getByRole('link',{name:'Журнал доставок',exact:true}).click();
  await expect(page).toHaveURL(/\/admin\/chat\/deliveries$/);
  await expect(page.getByText('Доставка не подтверждена',{exact:true})).toBeVisible();
  await expect(page.getByText('Отменено',{exact:true})).toBeVisible();
  await capture(page,'delivery-journal');
  const retry=page.getByRole('button',{name:'Повторить отправку',exact:true});
  await retry.focus();
  await page.keyboard.press('Enter');
  const dialog=page.getByRole('dialog');
  await expect(dialog.getByText('Сообщение могло уже появиться в Microsoft Teams. Повторная отправка может создать дубликат.',{exact:true})).toBeVisible();
  await expect(dialog.getByRole('button',{name:'Отмена',exact:true})).toBeFocused();
  await capture(page,'delivery-retry-warning');
  await page.keyboard.press('Escape');
  await expect(retry).toBeFocused();
  expect(retries).toBe(0);
  await retry.click();
  await dialog.getByRole('button',{name:'Повторить отправку',exact:true}).click();
  await expect(page.getByText('В очереди',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Обновить журнал',exact:true})).toBeFocused();
  expect(retries).toBe(1);
});

test('the Teams personal tab opens chat linking and Taskcup with keyboard navigation',async ({page})=>{
  const tab=await page.goto('/api/chat/teams/tab');
  expect(tab?.status()).toBe(200);
  await expect(page.getByRole('heading',{name:'Taskcup в Teams',exact:true})).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link',{name:'Открыть Taskcup',exact:true})).toBeFocused();
  await page.keyboard.press('Tab');
  const settings=page.getByRole('link',{name:'Привязать аккаунт',exact:true});
  await expect(settings).toBeFocused();
  await expect(settings).toHaveAttribute('href','/profile/chat');
  await capture(page,'teams-launch');
});
