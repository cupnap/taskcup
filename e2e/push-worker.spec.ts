import {createDecipheriv,createECDH,hkdfSync,randomBytes,randomUUID} from 'node:crypto';
import type {APIResponse,BrowserContext,Page} from '@playwright/test';
import {expect,projectKey,signIn} from './fixtures';
import {pwaTest} from './pwa-loopback';

pwaTest.use({channel:'chromium'});

type PushMessage = {topic:string;body:string};

function pushSubscription() {
  const endpoint = 'https://push-fixture:9443/' + randomUUID();
  const key = createECDH('prime256v1');
  const p256dh = key.generateKeys();
  const auth = randomBytes(16);
  return {
    device:{endpoint,p256dh:p256dh.toString('base64url'),auth:auth.toString('base64url'),kinds:['created','commented']},
    async messages():Promise<PushMessage[]> {
      return (await fetch(endpoint)).json();
    },
    decode(message:PushMessage) {
      const record = Buffer.from(message.body,'base64url');
      const serverKey = record.subarray(21,21+record[20]!);
      const encrypted = record.subarray(21+record[20]!);
      const info = Buffer.concat([Buffer.from('WebPush: info\0'),p256dh,serverKey]);
      const ikm = Buffer.from(hkdfSync('sha256',key.computeSecret(serverKey),auth,info,32));
      const salt = record.subarray(0,16);
      const derive = (label:string,size:number) =>
        Buffer.from(hkdfSync('sha256',ikm,salt,'Content-Encoding: '+label+'\0',size));
      const decipher = createDecipheriv('aes-128-gcm',derive('aes128gcm',16),derive('nonce',12));
      decipher.setAuthTag(encrypted.subarray(-16));
      return Buffer.concat([decipher.update(encrypted.subarray(0,-16)),decipher.final()]).subarray(0,-1).toString();
    },
  };
}

async function payload<T>(response:APIResponse,status:number):Promise<T> {
  expect(response.status(),await response.text()).toBe(status);
  return response.json();
}

async function installedWorker(page:Page,context:BrowserContext,origin:string) {
  await context.grantPermissions(['notifications'],{origin});
  await page.goto('/projects');
  await page.waitForFunction(()=>navigator.serviceWorker.controller !== null);
  const cdp = await context.newCDPSession(page);
  const registeredScope = new Promise<string>(resolve => {
    cdp.on('ServiceWorker.workerRegistrationUpdated',({registrations})=>{
      const registration = registrations.find(entry=>entry.scopeURL===origin+'/' && !entry.isDeleted);
      if (registration) resolve(registration.registrationId);
    });
  });
  await cdp.send('ServiceWorker.enable');
  const registrationId = await registeredScope;
  return {
    push:(data:string)=>cdp.send('ServiceWorker.deliverPushMessage',{origin,registrationId,data}),
    notifications:()=>page.evaluate(async ()=>
      (await (await navigator.serviceWorker.ready).getNotifications()).map(notice=>({
        title:notice.title,body:notice.body,tag:notice.tag,data:notice.data,
        renotify:(notice as Notification & {renotify:boolean}).renotify,
      }))),
  };
}

pwaTest('Chromium worker shows issue details, groups by issue, opens it, and rechecks access',{tag:'@fixture:push-fixture'},async ({
  page,context,administrator,baseURL,
})=>{
  const origin = baseURL!;
  const headers = await signIn(page.request,administrator,origin);
  const profile = await payload<{id:string}>(await page.request.get('/api/profile'),200);
  const preferences = await payload<{events:Record<string,boolean>}>(await page.request.get('/api/notifications/preferences'),200);
  const saved = await page.request.put('/api/notifications/preferences',{headers,data:{events:preferences.events,muteOwnActions:false}});
  expect(saved.status(),await saved.text()).toBe(200);
  const project = await payload<{id:string}>(await page.request.post('/api/projects',{
    headers,data:{key:projectKey('PUSH'),name:'Доставка'},
  }),201);
  const subscription = pushSubscription();
  const registered = await page.request.post('/api/notifications/push',{headers,data:subscription.device});
  expect(registered.status(),await registered.text()).toBe(201);
  const create = async (title:string) => payload<{key:string;title:string}>(await page.request.post('/api/projects/'+project.id+'/issues',{
    headers,data:{title,assigneeId:profile.id},
  }),201);
  const message = async (index:number) => {
    await expect.poll(async ()=>(await subscription.messages()).length,{timeout:20_000}).toBeGreaterThan(index);
    return (await subscription.messages())[index]!;
  };

  const {push,notifications} = await installedWorker(page,context,origin);

  const first = await create('Сверить накладные для Северного склада');
  const created = await message(0);
  await push(subscription.decode(created));
  await expect.poll(notifications).toEqual([expect.objectContaining({
    title:expect.stringContaining(first.key),
    body:expect.stringContaining(administrator.name),
  })]);
  const [shown] = await notifications();
  expect(shown?.title).toContain(first.title);
  expect(shown?.body).toContain('Создание задачи');

  const commented = await page.request.post('/api/issues/'+first.key+'/comments',{headers,data:{body:'Проверить вернуть тару до среды.'}});
  expect(commented.status(),await commented.text()).toBe(201);
  const commentPush = await message(1);
  expect(commentPush.topic).toBe(created.topic);
  await push(subscription.decode(commentPush));
  await expect.poll(notifications).toEqual([expect.objectContaining({
    tag:shown!.tag,body:expect.stringContaining('Новый комментарий'),renotify:true,
  })]);

  const second = await create('Сверить закрытый номер телефона подрядчика');
  const secondPush = await message(2);
  expect(secondPush.topic).not.toBe(created.topic);
  await push(subscription.decode(secondPush));
  await expect.poll(notifications).toEqual(expect.arrayContaining([
    expect.objectContaining({tag:shown!.tag}),
    expect.objectContaining({title:expect.stringContaining(second.key)}),
  ]));

  const worker = context.serviceWorkers().find(entry=>new URL(entry.url()).origin===origin)!;
  // Headless Chromium has no notification tray. Dispatch a browser
  // NotificationEvent with the actual persistent notification to the installed
  // worker and keep its promise alive just as the browser does for a tray click.
  const clickNotification = (tag:string)=>worker.evaluate(async tag=>{
    const self = globalThis as unknown as EventTarget & {
      registration:ServiceWorkerRegistration;
      NotificationEvent:new(type:string,init:{notification:Notification})=>Event;
    };
    const notification = (await self.registration.getNotifications({tag}))[0]!;
    const event = new self.NotificationEvent('notificationclick',{notification});
    let completion:Promise<void>|undefined;
    Object.defineProperty(event,'waitUntil',{value:(promise:Promise<void>)=>{ completion = promise; }});
    self.dispatchEvent(event);
    if (!completion) throw Error('The worker did not handle notificationclick');
    await completion;
  },tag);
  await clickNotification(shown!.tag);
  await expect(page).toHaveURL(origin+'/browse/'+first.key);
  await expect(page.getByRole('heading',{name:first.title})).toBeVisible();
  await expect.poll(notifications).not.toEqual(expect.arrayContaining([expect.objectContaining({tag:shown!.tag})]));

  const secondNotice = (await notifications()).find(entry=>entry.title.includes(second.key))!;
  const deletion = await page.request.delete('/api/issues/'+second.key,{headers});
  expect(deletion.status(),await deletion.text()).toBe(204);
  await clickNotification(secondNotice.tag);
  await expect(page).toHaveURL(origin+'/projects?openNotifications=1');

  await push(subscription.decode(secondPush));
  const neutral = {title:'Taskcup',body:'У вас новое уведомление'};
  await expect.poll(notifications).toEqual(expect.arrayContaining([expect.objectContaining(neutral)]));
  expect(JSON.stringify(await notifications())).not.toContain(second.title);
});

pwaTest('Chromium worker localizes neutral notifications and defaults malformed data to English',{tag:'@fixture:push-fixture'},async ({page,context,administrator,baseURL})=>{
  const origin = baseURL!;
  await signIn(page.request,administrator,origin);
  const {push,notifications} = await installedWorker(page,context,origin);
  await push('{broken JSON');
  await expect.poll(notifications).toEqual([expect.objectContaining({title:'Taskcup',body:'You have a new notification'})]);
  await push(JSON.stringify({version:1,language:'es'}));
  await expect.poll(notifications).toEqual([expect.objectContaining({title:'Taskcup',body:'Tienes una nueva notificación'})]);
});

pwaTest('expired browser session clears the tray and subscription even when a push response is in flight',{tag:'@fixture:push-fixture'},
  async ({page,context,administrator,baseURL})=>{
  const origin = baseURL!;
  const headers = await signIn(page.request,administrator,origin);
  const profile = await payload<{id:string}>(await page.request.get('/api/profile'),200);
  const preferences = await payload<{events:Record<string,boolean>}>(await page.request.get('/api/notifications/preferences'),200);
  await payload(await page.request.put('/api/notifications/preferences',{
    headers,data:{events:preferences.events,muteOwnActions:false},
  }),200);
  const project = await payload<{id:string}>(await page.request.post('/api/projects',{
    headers,data:{key:projectKey('EXP'),name:'Проверка сессии устройства'},
  }),201);
  const subscription = pushSubscription();
  await payload(await page.request.post('/api/notifications/push',{headers,data:subscription.device}),201);
  const {push,notifications} = await installedWorker(page,context,origin);
  const notify = async (title:string,index:number) => {
    await payload(await page.request.post('/api/projects/'+project.id+'/issues',{
      headers,data:{title,assigneeId:profile.id},
    }),201);
    await expect.poll(async ()=>(await subscription.messages()).length,{timeout:20_000}).toBeGreaterThan(index);
    return subscription.decode((await subscription.messages())[index]!);
  };
  const visible = 'Закрыть поставку по договору Север–17';
  await push(await notify(visible,0));
  await expect.poll(notifications).toEqual([expect.objectContaining({title:expect.stringContaining(visible)})]);

  // Keep the worker's real, successful response open across expiration.
  const worker = context.serviceWorkers().find(entry=>new URL(entry.url()).origin===origin)!;
  await worker.evaluate(()=>{
    const state = globalThis as typeof globalThis & {
      releaseTestPush?:()=>void;
      testPushCompletion?:Promise<unknown>;
      ExtendableEvent:{prototype:{waitUntil(this:Event,work:Promise<unknown>):void}};
    };
    const events = state.ExtendableEvent.prototype;
    const wait = events.waitUntil;
    events.waitUntil = function (this:Event,work) {
      if (this.type==='push') {
        state.testPushCompletion = work;
        events.waitUntil = wait;
      }
      wait.call(this,work);
    };
    const original = state.fetch.bind(state);
    state.fetch = async (input,init) => {
      const response = await original(input,init);
      if (response.ok && init?.method!=='HEAD' && typeof input==='string' && input.startsWith('/api/notifications/push/deliveries/')) {
        const buffered = new Response(await response.arrayBuffer(),response);
        await new Promise<void>(resolve => { state.releaseTestPush = resolve; });
        state.fetch = original;
        return buffered;
      }
      return response;
    };
  });
  const delayed = push(await notify('Не показывать после истечения сессии',1));
  try {
    await expect.poll(()=>worker.evaluate(()=>'releaseTestPush' in globalThis)).toBe(true);
    // Chromium push access itself uses a provider. The fake browser
    // subscription keeps the test network local while the tray and SW are real.
    await page.addInitScript(()=>{
      localStorage.setItem('test-browser-subscription','active');
      PushManager.prototype.getSubscription = async () => ({
        unsubscribe:async () => {
          localStorage.removeItem('test-browser-subscription');
          return true;
        },
      } as PushSubscription);
    });
    await context.clearCookies({name:'taskcup_session'});
    await page.reload();
    await expect(page.getByRole('button',{name:'Войти',exact:true})).toBeVisible();
    await expect.poll(notifications).toEqual([]);
    await expect.poll(()=>page.evaluate(()=>localStorage.getItem('test-browser-subscription'))).toBeNull();
  } finally {
    await worker.evaluate(async ()=>{
      const state = globalThis as typeof globalThis & {releaseTestPush?:()=>void;testPushCompletion?:Promise<unknown>};
      state.releaseTestPush?.();
      await state.testPushCompletion;
    });
    await delayed;
  }
  expect(JSON.stringify(await notifications())).not.toContain('Не показывать после истечения сессии');
});

pwaTest('Chromium worker clears the tray after server session expiry with Taskcup closed',{tag:'@fixture:push-fixture'},async ({
  page,context,administrator,baseURL,
})=>{
  const origin=baseURL!;
  const headers=await signIn(page.request,administrator,origin);
  const {id:userId}=await payload<{id:string}>(await page.request.get('/api/profile'),200);
  const {events}=await payload<{events:Record<string,boolean>}>(await page.request.get('/api/notifications/preferences'),200);
  await payload(await page.request.put('/api/notifications/preferences',{headers,data:{events,muteOwnActions:false}}),200);
  const {id:projectId}=await payload<{id:string}>(await page.request.post('/api/projects',{
    headers,data:{key:projectKey('IDLE'),name:'Проверка срока сессии'},
  }),201);
  const sub=pushSubscription();
  await payload(await page.request.post('/api/notifications/push',{headers,data:sub.device}),201);
  const {push,notifications}=await installedWorker(page,context,origin);
  const checks: {status:number;background:string|undefined}[] = [];
  context.on('response',response => {
    const request = response.request();
    if (request.serviceWorker() && request.method()==='HEAD' &&
      new URL(request.url()).pathname.startsWith('/api/notifications/push/deliveries/')) {
      checks.push({status:response.status(),background:request.headers()['x-taskcup-background']});
    }
  });
  const notificationTitle='Сверить конфиденциальный договор Север–18';
  await payload(await page.request.post('/api/projects/'+projectId+'/issues',{
    headers,data:{title:notificationTitle,assigneeId:userId},
  }),201);
  await expect.poll(async ()=>(await sub.messages()).length,{timeout:20_000}).toBeGreaterThan(0);
  await push(sub.decode((await sub.messages())[0]!));
  await expect.poll(notifications).toEqual([expect.objectContaining({title:expect.stringContaining(notificationTitle)})]);
  await page.route('**/push-idle.html',route=>route.fulfill({
    contentType:'text/html',body:'<!doctype html><title>No Taskcup client</title>',
  }));
  await page.goto('/push-idle.html');
  await expect(page).toHaveTitle('No Taskcup client');
  await expect.poll(() => checks).toContainEqual({status:200,background:'1'});
  expect(await notifications()).toEqual([expect.objectContaining({title:expect.stringContaining(notificationTitle)})]);

  const cookie=(await context.cookies(origin)).find(cookie=>cookie.name==='taskcup_session')!;
  expect(cookie).toBeDefined();
  const {createHash}=await import('node:crypto');
  const {createRequire}=await import('node:module');
  // The driver is installed in the API workspace only.
  const {Pool}=createRequire('/work/apps/api/package.json')('pg') as {
    Pool: new (options:{connectionString:string|undefined}) => {
      query(sql:string,values:string[]):Promise<{rowCount:number|null}>;
      end():Promise<void>;
    };
  };
  const db=new Pool({connectionString:process.env.DATABASE_URL});
  try {
    const expiry=await db.query("UPDATE sessions SET expires_at=now()-interval '1 second' WHERE token_hash=$1",
      [createHash('sha256').update(cookie.value).digest('hex')]);
    expect(expiry.rowCount).toBe(1);
  } finally { await db.end(); }
  // APIRequestContext sees the same cookie but bypasses page and service-worker JS.
  expect((await page.request.get('/api/profile')).status()).toBe(401);
  const check=async ()=>(await notifications()).map(n=>n.title);
  try {
    await expect.poll(check,{timeout:17000}).toEqual([]);
    expect(checks).toContainEqual({status:401,background:'1'});
  } finally {
    // An ordinary page reload gives the client its first 401.
    await page.goto('/projects');
    await expect(page.getByRole('button',{name:'Войти',exact:true})).toBeVisible();
    await expect.poll(notifications).toEqual([]);
  }
});
