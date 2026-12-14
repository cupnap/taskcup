import type {PushRegistration} from '@taskcup/shared';
import {RequestError} from '../../client';
import {waitForPushCleanup} from '../../pwa/browser';
import {pushBindingKey as fingerprintKey} from '../../pwa/push-session';

type Subscription = Pick<PushRegistration,'endpoint'|'p256dh'|'auth'>;
type BrowserSubscription = {fingerprint:string; key:string; destination:Subscription};
type Failure = 'insecure' | 'install' | 'unsupported' | 'starting' | 'unavailable';
export type BrowserPush =
  | {kind:Failure}
  | {kind:'ready'; registration:ServiceWorkerRegistration; permission:NotificationPermission;
      browserHasSubscription:boolean; subscription:BrowserSubscription | null};

function iOSBrowser() {
  return /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function base64url(bytes:Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
}

function publicKeyBytes(publicKey:string) {
  const base64 = publicKey.replace(/-/g,'+').replace(/_/g,'/');
  return Uint8Array.from(atob(base64),character=>character.charCodeAt(0));
}

function readSubscription(subscription:PushSubscription):Subscription | null {
  const {endpoint,keys} = subscription.toJSON();
  return endpoint && keys?.p256dh && keys.auth
    ? {endpoint,p256dh:keys.p256dh,auth:keys.auth} : null;
}

async function fingerprint(subscription:Subscription) {
  const bytes = new TextEncoder().encode(JSON.stringify([subscription.endpoint,subscription.p256dh,subscription.auth]));
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)));
}

// The browser can rotate or revoke the subscription while the server still has the previous device.
export async function inspectBrowserPush():Promise<BrowserPush> {
  if (!window.isSecureContext) return {kind:'insecure'};
  if (iOSBrowser() && !window.matchMedia('(display-mode: standalone)').matches
    && !(navigator as Navigator & {standalone?:boolean}).standalone) return {kind:'install'};
  if (!('Notification' in window) || !('PushManager' in window) || !navigator.serviceWorker)
    return {kind:'unsupported'};
  try {
    await waitForPushCleanup();
    const registration = await navigator.serviceWorker.getRegistration('/');
    if (!registration?.active) return {kind:'starting'};
    const browserSubscription = await registration.pushManager.getSubscription();
    const publicKey = browserSubscription?.options.applicationServerKey;
    const stored = browserSubscription && readSubscription(browserSubscription);
    const expires = browserSubscription?.expirationTime;
    const current = stored && publicKey && (expires == null || expires > Date.now())
      ? {fingerprint:await fingerprint(stored),key:base64url(new Uint8Array(publicKey)),destination:stored} : null;
    return {kind:'ready',registration,permission:Notification.permission,browserHasSubscription:!!browserSubscription,subscription:current};
  } catch {
    return {kind:'unavailable'};
  }
}

export function storedPushBinding(fallback:string | null) {
  try { return localStorage.getItem(fingerprintKey); }
  catch { return fallback; }
}

export function setStoredPushBinding(value:string | null) {
  try {
    if (value === null) localStorage.removeItem(fingerprintKey);
    else localStorage.setItem(fingerprintKey,value);
  } catch {
    // A blocked store still allows the current page to remember the connection.
  }
}

export function watchPushBinding(refresh:()=>void) {
  const changed = (event:StorageEvent) => {
    if (event.key === fingerprintKey || event.key === null) refresh();
  };
  window.addEventListener('storage',changed);
  return ()=>window.removeEventListener('storage',changed);
}

export const pushBinding = (deviceId:string,digest:string) => deviceId + ':' + digest;

export async function unsubscribePush(registration:ServiceWorkerRegistration) {
  const active = await registration.pushManager.getSubscription();
  if (active && !await active.unsubscribe() && await registration.pushManager.getSubscription())
    throw new RequestError('PUSH_BROWSER_UNAVAILABLE',0);
}

export async function subscribePush(registration:ServiceWorkerRegistration,publicKey:string) {
  try {
    // Safari can show its permission prompt only when subscribe is called by the gesture.
    const subscription = await registration.pushManager.subscribe({
      userVisibleOnly:true, applicationServerKey:publicKeyBytes(publicKey),
    });
    const destination = readSubscription(subscription);
    if (!destination) throw Error();
    return {destination,fingerprint:await fingerprint(destination)};
  } catch {
    const permission = Notification.permission;
    throw new RequestError(permission==='denied' ? 'PUSH_PERMISSION_DENIED' :
      permission==='default' ? 'PUSH_PERMISSION_DISMISSED' : 'PUSH_BROWSER_UNAVAILABLE',0);
  }
}
