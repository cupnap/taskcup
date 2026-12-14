import {clearOffline,sessionEndedKey} from './storage';
import {dismissPushNotifications,pushBindingKey,pushSessionEnded} from './push-session';
import {forgetCommentDrafts} from '../ui/editor/drafts';

let worker:Promise<ServiceWorkerRegistration | undefined> | undefined;
let pushCleanup:Promise<void> | undefined;
const accountKey = 'taskcup.device-account';
let account:string|null = null;
let sessionEnd:string|null = null;

export function registerAppWorker() {
  if (!window.isSecureContext || !navigator.serviceWorker) return Promise.resolve(undefined);
  worker ??= navigator.serviceWorker.register('/service-worker.js').catch(() => {
    worker = undefined;
    return undefined;
  });
  return worker;
}

function readStorage(key:string,fallback:string|null) {
  try { return localStorage.getItem(key); }
  catch { return fallback; }
}

function setAccount(next:string|null) {
  account = next;
  try {
    if (next === null) localStorage.removeItem(accountKey);
    else localStorage.setItem(accountKey,next);
  } catch {
    // Keep tracking the account in this tab when storage is disabled.
  }
}

function broadcastSessionEnd() {
  sessionEnd = globalThis.crypto?.randomUUID?.() ?? String(Date.now())+Math.random();
  try { localStorage.setItem(sessionEndedKey,sessionEnd); }
  catch { /* The current tab still has a session generation. */ }
}

export function deviceSessionRevision() {
  return `${deviceAccount() ?? ''}/${readStorage(sessionEndedKey,sessionEnd) ?? ''}`;
}

export function deviceAccount() { return readStorage(accountKey,account); }

export function waitForPushCleanup() { return pushCleanup; }

function clearDevicePush(unsubscribe:boolean) {
  try { localStorage.removeItem(pushBindingKey); }
  catch { /* Push cleanup can still use the browser registration. */ }
  if (typeof navigator !== 'undefined' && navigator.serviceWorker) {
    const {serviceWorker} = navigator;
    const controller = serviceWorker.controller;
    controller?.postMessage({type:pushSessionEnded});
    const cleanup = serviceWorker.getRegistration('/')
      .then(async registration => {
        if (!registration) return;
        if (registration.active !== controller) registration.active?.postMessage?.({type:pushSessionEnded});
        await Promise.allSettled([
          dismissPushNotifications(registration),
          unsubscribe && registration.pushManager?.getSubscription().then(subscription=>subscription?.unsubscribe()),
        ]);
      }).catch(() => undefined);
    pushCleanup = Promise.all([pushCleanup,cleanup]).then(() => undefined);
    const pending = pushCleanup;
    void pending.then(() => { if (pushCleanup===pending) pushCleanup = undefined; });
  }
}

export function rememberDeviceAccount(userId:string) {
  const previous = deviceAccount();
  if (previous===userId) return;
  setAccount(userId);
  if (previous || readStorage(pushBindingKey,null)) {
    // The next account can still prove possession of a live browser
    // subscription when the user explicitly enables push again.
    clearDevicePush(false);
    broadcastSessionEnd();
  }
}

export function clearDeviceSession({purgeCommentDrafts = false}: {purgeCommentDrafts?: boolean} = {}) {
  const previous = deviceAccount();
  if (pushCleanup && !previous) return;
  // A second tab can flush its editor as soon as the session event unmounts it.
  if (purgeCommentDrafts && previous) forgetCommentDrafts(previous);
  setAccount(null);
  clearOffline();
  clearDevicePush(true);
  broadcastSessionEnd();
}

type InstallPrompt = Event & {
  prompt:()=>Promise<unknown>;
  userChoice:Promise<{outcome:'accepted'|'dismissed'}>;
};
let pendingInstall:InstallPrompt | undefined;
export const installEvent = 'taskcup:install-available';
if (typeof window !== 'undefined') window.addEventListener('beforeinstallprompt',event => {
  event.preventDefault();
  pendingInstall = event as InstallPrompt;
  window.dispatchEvent(new Event(installEvent));
});
if (typeof window !== 'undefined') window.addEventListener('appinstalled',() => {
  pendingInstall = undefined;
  window.dispatchEvent(new Event(installEvent));
});

export function canInstallApp() { return !!pendingInstall; }
export function installedApp() {
  return window.matchMedia('(display-mode: standalone)').matches ||
    ('standalone' in navigator && navigator.standalone === true);
}
export async function installApp() {
  const prompt = pendingInstall;
  if (!prompt) return;
  pendingInstall = undefined;
  window.dispatchEvent(new Event(installEvent));
  await prompt.prompt();
  await prompt.userChoice;
}
