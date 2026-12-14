/// <reference lib="webworker" />

import {localeDirection, matchLocale, type AppLocale} from '../../../../packages/shared/src/modules/localization/locale-tags';
import type {NotificationKind, PushDeliveryDetails} from '@taskcup/shared';
import packs from 'virtual:taskcup-push-messages';
import {dismissPushNotifications,pushSessionEnded,pushTag} from './push-session';

const worker = globalThis as unknown as ServiceWorkerGlobalScope;
const prefix = 'taskcup-offline-';
const cacheName = prefix + '__TASKCUP_OFFLINE_VERSION__';
const appShell = '/offline.html';
const shellAssets = [appShell,'/offline.css','/offline.js','/pwa/192.png','/pwa/512.png','/manifest.webmanifest',
  ...'__TASKCUP_OFFLINE_ASSETS__'.split(',').filter(Boolean)];
const shellRequests = new Set(shellAssets.slice(1));
const appNavigation = /^\/(?:$|offline\.html$|browse(?:\/|$)|projects(?:\/|$)|search(?:\/|$)|dashboards?(?:\/|$)|profile(?:\/|$))/;
const feed = '/projects?openNotifications=1';
const unauthenticated = Symbol();
const trayCheckIntervalMs = 5_000;
const trayDetailsLifetimeMs = 25_000;
let pushGeneration = 0;
let trayWork:Promise<void> = Promise.resolve();
let trayInitialized:Promise<void>|undefined;
let trayWatch:{generation:number;deadline:number}|undefined;
function message(key: `change.${NotificationKind}` | 'push.newNotification', language: AppLocale) {
  return packs[language]?.['notifications.' + key] ?? packs.en['notifications.' + key]!;
}

function deliveryId(value:unknown) {
  return typeof value==='string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value) ? value : undefined;
}

function sameOriginPath(path:unknown) {
  if (typeof path!=='string' || !path.startsWith('/')) return;
  const url = new URL(path,worker.location.origin);
  if (url.origin===worker.location.origin) return url.pathname+url.search+url.hash;
}

function fetchDelivery(id:string,method:'GET'|'HEAD' = 'GET') {
  return fetch('/api/notifications/push/deliveries/'+id,{
    method,credentials:'same-origin',mode:'same-origin',cache:'no-store',redirect:'error',
    headers:{'X-Taskcup-Background':'1'},signal:AbortSignal.timeout(3000),
  });
}

async function loadNotice(id:string|undefined):Promise<PushDeliveryDetails|typeof unauthenticated|undefined> {
  if (!id) return;
  try {
    const response = await fetchDelivery(id);
    if (response.status===401) return unauthenticated;
    if (!response.ok) return;
    const notice = await response.json() as PushDeliveryDetails;
    const href = sameOriginPath(notice.href);
    if (href && typeof notice.title==='string' &&
      (notice.actor===null || typeof notice.actor==='string') && (notice.key===null || typeof notice.key==='string') &&
      Object.hasOwn(packs.en,'notifications.change.' + notice.kind) && typeof notice.topic==='string' && /^[\w-]{1,32}$/.test(notice.topic)) {
      return {...notice,href};
    }
  } catch {
    // On a slow connection or a response without details, the feed remains available.
  }
}

function updateTray<T>(work:()=>Promise<T>) {
  const pending = trayWork.then(work);
  trayWork = pending.then(()=>{},()=>{});
  return pending;
}

function invalidatePush(unsubscribe = false) {
  ++pushGeneration;
  return updateTray(async () => {
    await Promise.allSettled([
      dismissPushNotifications(worker.registration),
      unsubscribe && worker.registration.pushManager?.getSubscription().then(subscription=>subscription?.unsubscribe()),
    ]);
  });
}

async function richNotices() {
  return (await worker.registration.getNotifications()).flatMap(notification => {
    const id = notification.tag.startsWith(pushTag+':') && notification.data?.rich===true
      ? deliveryId(notification.data.id) : undefined;
    return id ? [{id,notification,shownAt:Number(notification.data.shownAt) || 0}] : [];
  });
}

function initializeTray() {
  // An OS suspension can interrupt timers. On wake, clear titles orphaned
  // by a previous worker before disclosing anything in this worker.
  trayInitialized ??= updateTray(async () => {
    for (const {notification} of await richNotices()) notification.close();
  }).catch(() => undefined);
  return trayInitialized;
}

function watchTray(generation:number) {
  if (generation!==pushGeneration || trayWatch?.generation===generation) return;
  const watch = {generation,deadline:Date.now()+trayDetailsLifetimeMs};
  trayWatch = watch;
  const finish = () => { if (trayWatch===watch) trayWatch = undefined; };
  const check = async () => {
    await new Promise<void>(resolve => setTimeout(resolve,Math.min(trayCheckIntervalMs,Math.max(0,watch.deadline-Date.now()))));
    if (generation!==pushGeneration) return finish();
    const oldest = await updateTray(async () => {
      const [oldest] = (await richNotices()).sort((a,b) => a.shownAt-b.shownAt);
      if (!oldest) finish();
      return oldest;
    });
    if (!oldest || generation!==pushGeneration) return finish();
    // The delivery endpoint checks both the current session and the binding
    // of this receipt. Background requests do not renew idle sessions.
    const response = Date.now()<watch.deadline ? await fetchDelivery(oldest.id,'HEAD').catch(() => undefined) : undefined;
    if (generation!==pushGeneration) return finish();
    if (response?.status===404 && Date.now()<watch.deadline) {
      await updateTray(async () => {
        if (generation!==pushGeneration) return;
        const sameReceipt = (await richNotices()).find(({id}) => id===oldest.id);
        sameReceipt?.notification.close();
      });
    }
    if ((response?.ok || response?.status===404) && Date.now()<watch.deadline) {
      void check().catch(finish);
      return;
    }
    if (response?.status===401) {
      await invalidatePush(true);
    } else if (response?.status===403) {
      await invalidatePush();
    } else {
      await updateTray(async () => {
        finish();
        if (generation===pushGeneration) {
          for (const {notification} of await richNotices()) notification.close();
        }
      });
    }
    finish();
  };
  // Extend only the first check. Some browsers serialize subsequent push
  // deliveries until this event settles, so the remaining checks use timers.
  return check().catch(finish);
}

worker.addEventListener('install',event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    // Shell caching never carries cookies or private responses.
    await cache.addAll(shellAssets.map(path=>new Request(path,{credentials:'omit',cache:'reload'})));
    await worker.skipWaiting();
  })());
});

worker.addEventListener('activate',event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith(prefix) && key!==cacheName) await caches.delete(key);
    }
    // A previous worker version may have shown titles without a lifetime.
    await dismissPushNotifications(worker.registration).catch(() => undefined);
    await worker.clients.claim();
  })());
});

worker.addEventListener('fetch',event => {
  const {request} = event;
  if (request.method!=='GET') return;
  const url = new URL(request.url);
  if (url.origin!==worker.location.origin) return;
  if (request.mode==='navigate' && appNavigation.test(url.pathname)) {
    event.respondWith(fetch(request).catch(async () =>
      await (await caches.open(cacheName)).match(appShell) ?? Response.error()));
  } else if (shellRequests.has(url.pathname) && !url.search) {
    event.respondWith(fetch(request).catch(async () =>
      await (await caches.open(cacheName)).match(url.pathname) ?? Response.error()));
  }
});

worker.addEventListener('message',event => {
  if (event.data?.type===pushSessionEnded) event.waitUntil(invalidatePush());
});

worker.addEventListener('push',event => {
  const generation = pushGeneration;
  event.waitUntil((async () => {
    await initializeTray();
    let language:AppLocale = 'en';
    let id:string|undefined;
    try {
      const payload:unknown = event.data?.json();
      if (typeof payload==='object' && payload!==null && 'version' in payload && payload.version===1) {
        language = ('locale' in payload && typeof payload.locale === 'string' ? matchLocale(payload.locale) : undefined)
          ?? ('language' in payload && typeof payload.language === 'string' ? matchLocale(payload.language) : undefined)
          ?? 'en';
        id = 'id' in payload ? deliveryId(payload.id) : undefined;
      }
    } catch { /* Invalid messages still show a notification. */ }
    const notice = await loadNotice(id);
    if (generation!==pushGeneration) return;
    if (notice===unauthenticated) {
      await invalidatePush(true);
      return;
    }
    const subject = notice ? [notice.key,notice.title].filter(Boolean).join(' · ') : 'Taskcup';
    const body = notice ? [notice.actor,message(`change.${notice.kind}`,language)].filter(Boolean).join(' · ') :
      message('push.newNotification',language);
    const group = notice?.topic ?? id;
    const options:NotificationOptions & {renotify:boolean} = {
      body,lang:language,dir:localeDirection(language),icon:'/pwa/192.png',tag:group ? pushTag+':'+group : pushTag,renotify:true,
      data:{id,rich:!!notice,shownAt:Date.now()},
    };
    let checking:Promise<void>|undefined;
    await updateTray(async () => {
      // The response can arrive after this browser has logged out or switched users.
      if (generation!==pushGeneration) return;
      await worker.registration.showNotification(subject,options);
      if (notice) checking = watchTray(generation);
    });
    await checking;
  })());
});

worker.addEventListener('notificationclick',event => {
  event.notification.close();
  const generation = pushGeneration;
  event.waitUntil((async () => {
    await initializeTray();
    const notice = await loadNotice(deliveryId(event.notification.data?.id));
    if (notice===unauthenticated && generation===pushGeneration) await invalidatePush(true);
    const target = generation===pushGeneration && notice!==unauthenticated ? notice?.href ?? feed : feed;
    const windows = await worker.clients.matchAll({type:'window',includeUncontrolled:true});
    const existing = windows.find(client=>new URL(client.url).origin===worker.location.origin);
    if (existing) {
      const updated = await existing.navigate(target).catch(()=>null);
      if (updated) {
        await updated.focus().catch(()=>undefined);
        return;
      }
    }
    await worker.clients.openWindow(target);
  })());
});
