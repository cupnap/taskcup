import {createECDH,randomBytes} from 'node:crypto';
import type {Page} from '@playwright/test';
import type {PushConfiguration} from '../packages/shared/src';
import {expect,signIn,test,uniqueEmail,uniqueTag} from './fixtures';
import {captureScreen} from './screen-audit';

async function simulateBrowserPush(page:Page) {
  const client=createECDH('prime256v1');
  await page.addInitScript(({tag,p256dh,auth})=>{
    Object.defineProperty(window,'isSecureContext',{value:true});
    Object.defineProperty(window,'Notification',{value:{
      get permission() { return sessionStorage.getItem('test-push-permission') ?? 'default'; },
    }});
    Object.defineProperty(window,'PushManager',{value:class {}});
    // The test site's container hostname uses HTTP. Browsers only expose SubtleCrypto in a secure context.
    if (!crypto.subtle) Object.defineProperty(crypto,'subtle',{value:{
      digest: (_algorithm:string,data:Uint8Array) => Promise.resolve(data.slice().buffer),
    }});
    const toSubscription=(saved:{endpoint:string; key:number[]; expirationTime:number|null})=>({
      endpoint:saved.endpoint,
      expirationTime:saved.expirationTime,
      options:{applicationServerKey:Uint8Array.from(saved.key).buffer},
      toJSON:()=>({endpoint:saved.endpoint,keys:{p256dh,auth}}),
      unsubscribe:()=>{
        sessionStorage.removeItem('test-push-subscription');
        return Promise.resolve(true);
      },
    });
    const registration={
      active:{},
      getNotifications:async () => (JSON.parse(sessionStorage.getItem('test-push-tray') ?? '[]') as string[]).map(tag=>({
        tag,
        close:()=> {
          const current = JSON.parse(sessionStorage.getItem('test-push-tray') ?? '[]') as string[];
          sessionStorage.setItem('test-push-tray',JSON.stringify(current.filter(entry=>entry!==tag)));
        },
      })),
      pushManager:{
        getSubscription() {
          const saved=sessionStorage.getItem('test-push-subscription');
          return Promise.resolve(saved ? toSubscription(JSON.parse(saved)) : null);
        },
        subscribe({applicationServerKey}:{applicationServerKey:Uint8Array}) {
          const active=navigator.userActivation.isActive;
          sessionStorage.setItem('test-push-gesture',String(active));
          if (!active) return Promise.reject(new Error('PushManager.subscribe requires the click'));
          const decision=sessionStorage.getItem('test-push-decision') ?? 'granted';
          sessionStorage.setItem('test-push-permission',decision);
          if (decision!=='granted') return Promise.reject(new Error('Permission denied'));
          const generation=Number(sessionStorage.getItem('test-push-generation') ?? '0')+1;
          sessionStorage.setItem('test-push-generation',String(generation));
          const saved={endpoint:'https://push-fixture:9443/' + tag + '/' + generation,
            key:Array.from(applicationServerKey),expirationTime:null};
          sessionStorage.setItem('test-push-subscription',JSON.stringify(saved));
          return Promise.resolve(toSubscription(saved));
        },
      },
    };
    Object.defineProperty(navigator,'serviceWorker',{value:Object.assign(new EventTarget(),{
      ready:Promise.resolve(registration),
      getRegistration:()=>Promise.resolve(registration),
      register:()=>Promise.resolve(registration),
    })});
  },{tag:uniqueTag(),p256dh:client.generateKeys().toString('base64url'),auth:randomBytes(16).toString('base64url')});
}

test('push settings connect only from a gesture, save device types, reconnect, and disconnect',{tag:'@fixture:push-fixture'},async ({page,administrator,baseURL})=>{
  await simulateBrowserPush(page);
  const headers=await signIn(page.request,administrator,baseURL!);
  await page.goto('/profile');
  const panel=page.getByRole('region',{name:'Push-уведомления',exact:true});
  const enable=panel.getByRole('button',{name:'Включить на этом устройстве',exact:true});
  await expect(enable).toBeEnabled();
  expect(await page.evaluate(()=>sessionStorage.getItem('test-push-gesture'))).toBeNull();
  await enable.click();
  await expect(panel.getByText('Подключено',{exact:true})).toBeVisible();
  await expect(panel.getByText('Типы событий',{exact:true})).toBeFocused();
  expect(await page.evaluate(()=>sessionStorage.getItem('test-push-gesture'))).toBe('true');
  const list=async ():Promise<PushConfiguration>=>{
    const result=await page.request.get('/api/notifications/push');
    expect(result.status(),await result.text()).toBe(200);
    return result.json();
  };
  const initial=(await list()).devices[0]!;
  await expect(panel).not.toContainText('push-fixture:9443');
  await panel.getByText('Типы событий',{exact:true}).click();
  await panel.getByRole('checkbox',{name:'Новые комментарии'}).uncheck();
  await panel.getByRole('button',{name:'Сохранить изменения',exact:true}).click();
  await expect(panel.getByText('Изменения сохранены',{exact:true})).toBeVisible();
  const saved=(await list()).devices[0]!;
  expect(saved.kinds).not.toContain('commented');
  expect(saved.version).toBeGreaterThan(initial.version);

  const overwritten=await page.request.patch('/api/notifications/push/' + saved.id,{
    headers,data:{version:saved.version,kinds:saved.kinds.filter(kind=>kind!=='updated')},
  });
  expect(overwritten.status(),await overwritten.text()).toBe(200);
  const latest=(await list()).devices[0]!;
  await panel.getByRole('checkbox',{name:'Новые комментарии'}).check();
  await panel.getByRole('button',{name:'Сохранить изменения',exact:true}).click();
  await expect(panel.getByRole('alert')).toContainText('Настройки устройства изменились');
  await panel.getByRole('button',{name:'Обновить список устройств'}).click();
  await expect(panel.getByRole('alert')).toHaveCount(0);

  await page.evaluate(()=>{
    const subscription=JSON.parse(sessionStorage.getItem('test-push-subscription')!);
    sessionStorage.setItem('test-push-subscription',JSON.stringify({...subscription,expirationTime:Date.now()-1000}));
    window.dispatchEvent(new Event('focus'));
  });
  await panel.getByRole('button',{name:'Сбросить подписку браузера',exact:true}).click();
  await panel.getByRole('button',{name:'Подключить заново',exact:true}).click();
  await expect(panel.getByText('Подключено',{exact:true})).toBeVisible();
  const repaired=await list();
  expect(repaired.devices).toHaveLength(1);
  expect(repaired.devices[0]?.id).not.toBe(initial.id);
  expect(repaired.devices[0]?.kinds).toEqual(latest.kinds);
  await panel.getByRole('button',{name:'Отключить это устройство',exact:true}).click();
  await expect(enable).toBeEnabled();
  await expect(enable).toBeFocused();
  expect((await list()).devices).toEqual([]);
  expect(await page.evaluate(()=>sessionStorage.getItem('test-push-subscription'))).toBeNull();

  await page.evaluate(()=>{
    sessionStorage.setItem('test-push-permission','default');
    sessionStorage.setItem('test-push-decision','denied');
  });
  await enable.click();
  await expect(panel.getByText('Разрешите уведомления для Taskcup в настройках браузера или устройства.')).toBeVisible();
  expect((await list()).devices).toEqual([]);

  await page.addInitScript(()=>{
    Object.defineProperty(navigator,'userAgent',{
      value:'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) Version/18.1 Mobile/15E148 Safari/604.1',
    });
    Object.defineProperty(navigator,'standalone',{value:false});
    sessionStorage.removeItem('test-push-gesture');
  });
  await page.reload();
  await expect(panel.getByText(/На iPhone и iPad откройте меню «Поделиться»/)).toBeVisible();
  await expect(enable).toHaveCount(0);
  expect(await page.evaluate(()=>sessionStorage.getItem('test-push-gesture'))).toBeNull();
});

test('shared browser reuses a current subscription and shows push settings in both locales',{tag:'@fixture:push-fixture'},async ({page,administrator,baseURL})=>{
  await simulateBrowserPush(page);
  const firstHeaders = await signIn(page.request,administrator,baseURL!);
  const account = {name:'Пример Подписчика Push',email:uniqueEmail('shared-push'),password:'Длинный-Пароль-Пользователя-753'};
  const invite = await page.request.post('/api/invites',{headers:firstHeaders,data:{name:account.name,email:account.email}});
  expect(invite.status(),await invite.text()).toBe(201);
  const token = new URL((await invite.json() as {url:string}).url).searchParams.get('token');
  const accepted = await page.request.post('/api/invites/accept',{headers:firstHeaders,data:{token,password:account.password}});
  expect(accepted.status(),await accepted.text()).toBe(204);
  await page.goto('/profile');
  const ruPanel = page.getByRole('region',{name:'Push-уведомления',exact:true});
  const readBinding = () => page.evaluate(()=>sessionStorage.getItem('test-push-subscription'));
  await ruPanel.getByRole('button',{name:'Включить на этом устройстве',exact:true}).click();
  await expect(ruPanel.getByText('Подключено',{exact:true})).toBeVisible();
  const original = await readBinding();
  expect(original).toBeTruthy();
  await page.evaluate(()=>sessionStorage.setItem('test-push-tray',JSON.stringify(['taskcup-notifications:first-issue','another-app'])));

  // Sign in with the live browser subscription and no explicit logout.
  const secondHeaders = await signIn(page.request,account,baseURL!);
  await page.reload();
  await expect.poll(()=>page.evaluate(()=>sessionStorage.getItem('test-push-tray'))).toBe('["another-app"]');
  await ruPanel.getByRole('button',{name:'Включить на этом устройстве',exact:true}).click();
  await expect(ruPanel.getByText('Подключено',{exact:true})).toBeVisible();
  expect(await readBinding()).toBe(original);
  await ruPanel.getByText('Типы событий',{exact:true}).click();
  await captureScreen(page,'push-settings','preferences',['light','dark'],()=>ruPanel.scrollIntoViewIfNeeded());

  const changed = await page.request.patch('/api/profile',{headers:secondHeaders,data:{name:account.name,language:'en',theme:'system'}});
  expect(changed.status(),await changed.text()).toBe(200);
  await page.reload();
  const enPanel = page.getByRole('region',{name:'Push notifications',exact:true});
  await expect(enPanel.getByText('Connected',{exact:true})).toBeVisible();
  await enPanel.getByText('Event types',{exact:true}).click();
  await captureScreen(page,'push-settings','preferences',['light','dark'],()=>enPanel.scrollIntoViewIfNeeded(),'en');
  await enPanel.getByRole('button',{name:'Disconnect this device',exact:true}).click();
  await expect(enPanel.getByRole('button',{name:'Enable on this device',exact:true})).toBeEnabled();
  await signIn(page.request,administrator,baseURL!);
  const first = await page.request.get('/api/notifications/push',{headers:firstHeaders});
  expect(first.status()).toBe(200);
  expect((await first.json() as PushConfiguration).devices).toEqual([]);
});
