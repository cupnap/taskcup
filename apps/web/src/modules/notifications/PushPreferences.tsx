import {useEffect,useId,useRef,useState} from 'react';
import {notificationKinds,pushRegistrationSchema,pushUpdateSchema,
  type NotificationKind,type PushConfiguration,type PushDevice,type User} from '@taskcup/shared';
import {command,get,RequestError,send} from '../../client';
import {useText,type MessageKey} from '../../i18n';
import {Badge,Loading,Notice} from '../../ui/components';
import {useResource,useTask} from '../../ui/hooks';
import {
  inspectBrowserPush,pushBinding,setStoredPushBinding,storedPushBinding,subscribePush,
  unsubscribePush,watchPushBinding,type BrowserPush,
} from './push-browser';
import './push-style.css';

const pushPath = '/notifications/push';
const devicePath = (id:string) => pushPath + '/' + encodeURIComponent(id);
const browserHelp = {
  insecure:'notifications.push.insecure',
  install:'notifications.push.install',
  unsupported:'notifications.push.unsupported',
  starting:'notifications.push.starting',
  unavailable:'notifications.push.unavailable',
} as const satisfies Record<Exclude<BrowserPush['kind'],'ready'>,MessageKey>;

export function PushPreferencesSection({userId,canManage}:{userId:string;canManage:boolean}) {
  const {t} = useText();
  const title = useId();
  const panel = useRef<HTMLElement>(null);
  const active = useRef(false);
  const focusAfterAction = useRef<{detailId:string}|{removedId:string}>(undefined);
  const binding = useRef<string|null>(null);
  const config = useResource<PushConfiguration>(pushPath);
  const task = useTask();
  const [browser,setBrowser] = useState<BrowserPush>();
  const [probe,setProbe] = useState(0);
  useEffect(() => {
    active.current = true;
    let disposed = false;
    let serial = 0;
    const refresh = () => {
      if (disposed) return;
      const ticket = ++serial;
      void inspectBrowserPush().then(result=>{
        if (!disposed && ticket === serial) setBrowser(result);
      });
    };
    const becameVisible = () => { if (!document.hidden) refresh(); };
    if (window.isSecureContext) {
      navigator.serviceWorker?.addEventListener('controllerchange',refresh);
      void navigator.serviceWorker?.ready.then(refresh,()=>{});
    }
    window.addEventListener('focus',refresh);
    document.addEventListener('visibilitychange',becameVisible);
    const unwatch = watchPushBinding(refresh);
    refresh();
    return () => {
      disposed = true;
      active.current = false;
      unwatch();
      if (window.isSecureContext) navigator.serviceWorker?.removeEventListener('controllerchange',refresh);
      window.removeEventListener('focus',refresh);
      document.removeEventListener('visibilitychange',becameVisible);
    };
  },[probe]);

  const current = config.data?.devices.find(device=>device.currentSession);
  const savedBinding = storedPushBinding(binding.current);
  const resetRequired = browser?.kind==='ready' && browser.browserHasSubscription &&
    (!browser.subscription || browser.subscription.key!==config.data?.publicKey);
  const connected = !!(current && browser?.kind === 'ready' && browser.permission === 'granted'
    && browser.subscription?.key === config.data?.publicKey
    && browser.subscription?.fingerprint
    && pushBinding(current.id,browser.subscription.fingerprint) === savedBinding);
  useEffect(()=>{
    const target = focusAfterAction.current;
    if (!target || task.busy) return;
    if ('detailId' in target ? !connected || current?.id !== target.detailId
      : config.data?.devices.some(device=>device.id === target.removedId)) return;
    const element = panel.current?.querySelector<HTMLElement>(
      'detailId' in target ? '[data-push-current] summary' : '[data-push-action]',
    );
    (element ?? panel.current?.querySelector<HTMLElement>('h2'))?.focus();
    focusAfterAction.current = undefined;
  },[task.busy,connected,current?.id,config.data]);

  const refreshBrowser = () => setProbe(previous=>previous+1);
  function remember(value:string|null) {
    binding.current = value;
    setStoredPushBinding(value);
  }
  function resetBrowser(registration:ServiceWorkerRegistration) {
    void task.run(async () => {
      try {
        await unsubscribePush(registration);
        remember(null);
      } finally {
        if (active.current) refreshBrowser();
      }
    },'notifications.push.browserReset');
  }
  function connect(browser:Extract<BrowserPush,{kind:'ready'}>,publicKey:string) {
    void task.run(async () => {
      try {
        const created = browser.subscription ?? await subscribePush(browser.registration,publicKey);
        const profile = await get<User>('/profile',{background:true});
        if (!active.current || profile.id !== userId) throw new RequestError('PUSH_ACCOUNT_CHANGED',409);
        const latest = await get<PushConfiguration>(pushPath);
        const existing = latest.devices.find(device=>device.currentSession);
        if (!active.current || latest.publicKey!==publicKey || existing?.id !== current?.id)
          throw new RequestError('PUSH_DEVICE_CHANGED',409);
        const registered = await send<PushDevice>(pushPath,'POST',pushRegistrationSchema,{
          ...created.destination,userId,kinds:existing?.kinds ?? notificationKinds,
          ...(existing && {replace:{id:existing.id,version:existing.version}}),
        });
        if (!active.current) return;
        remember(pushBinding(registered.id,created.fingerprint));
        focusAfterAction.current = {detailId:registered.id};
      } finally {
        if (active.current) {
          config.refresh();
          refreshBrowser();
        }
      }
    });
  }
  function remove(device:PushDevice) {
    void task.run(async () => {
      await command(devicePath(device.id),'DELETE');
      if (!active.current) return;
      if (device.currentSession) {
        remember(null);
        if (browser?.kind === 'ready') await unsubscribePush(browser.registration).catch(()=>{});
      }
      focusAfterAction.current = {removedId:device.id};
      config.refresh();
      refreshBrowser();
    },'notifications.push.removed');
  }

  let help:MessageKey|undefined;
  if (browser?.kind === 'ready') {
    if (browser.permission === 'denied' && task.error !== 'PUSH_PERMISSION_DENIED') help = 'notifications.push.permission';
    else if (browser.permission !== 'denied' && current && !connected) help = 'notifications.push.expired';
  } else if (browser) help = browserHelp[browser.kind];
  const canConnect = browser?.kind === 'ready' && browser.permission !== 'denied' && canManage && !connected;
  return <section className="panel push-panel" id="push-notifications" aria-labelledby={title} ref={panel}>
    <header>
      <h2 id={title} tabIndex={-1}>{t('notifications.push.title')}</h2>
      <p>{t('notifications.push.summary')}</p>
    </header>
    {config.error ? <div className="push-status">
      <Notice error={config.error} />
      <button type="button" className="text-btn" onClick={config.refresh}>{t('workspace.retry')}</button>
    </div> : !config.data || !browser ? <Loading /> : <>
      {(help || canConnect || task.error || task.success) && <div className="push-status">
        {help && <p>{t(help)}</p>}
        {canConnect && <button type="button" className="btn primary" data-push-action disabled={task.busy}
          onClick={()=>resetRequired ? resetBrowser(browser.registration) : connect(browser,config.data!.publicKey)}>
          {t(resetRequired ? 'notifications.push.resetBrowser' : current ? 'notifications.push.reconnect' : 'notifications.push.enable')}
        </button>}
        {(browser.kind === 'unavailable' || browser.kind === 'starting') &&
          <button type="button" className="text-btn" onClick={refreshBrowser}>{t('workspace.retry')}</button>}
        <Notice error={task.error} success={task.success}/>
      </div>}
      {config.data.devices.length > 0 && <ul className="push-devices">
        {[...config.data.devices].sort((a,b)=>Number(b.currentSession)-Number(a.currentSession)).map(device=>
          <li key={device.id} data-push-current={device.currentSession || undefined}>
            <PushDeviceSettings key={device.version} device={device}
              connected={device.currentSession && connected} busy={task.busy} canManage={canManage}
              remove={()=>remove(device)} reload={config.refresh}/>
          </li>,
        )}
      </ul>}
    </>}
  </section>;
}

function PushDeviceSettings({device,connected,busy,canManage,remove,reload}:{
  device:PushDevice;connected:boolean;busy:boolean;canManage:boolean;remove:()=>void;reload:()=>void;
}) {
  const {t,date} = useText();
  const [saved,setSaved] = useState(device);
  const [draft,setDraft] = useState(device.kinds);
  const task = useTask();
  const dateLabel = t('notifications.push.registered',{date:date(device.createdAt)});
  const dirty = draft.length !== saved.kinds.length || draft.some(kind=>!saved.kinds.includes(kind));
  function change(kind:NotificationKind,checked:boolean) {
    setDraft(previous=>checked ? [...previous,kind] : previous.filter(value=>value!==kind));
  }
  return <>
    <div className="push-device-heading">
      <div>
        <h3>{t(device.currentSession ? 'notifications.push.current' : 'notifications.push.other')}</h3>
        <p>{dateLabel} {connected && <Badge text={t('notifications.push.active')} variant="live"/>}</p>
      </div>
      {canManage && <button type="button" className="btn" disabled={busy || task.busy}
        aria-label={device.currentSession ? undefined : t('notifications.push.removeOther',{date:date(device.createdAt)})} onClick={remove}>
        {t(device.currentSession ? 'notifications.push.removeCurrent' : 'notifications.push.remove')}
      </button>}
    </div>
    <details className="push-device-types">
      <summary>{t('notifications.push.types')}</summary>
      <form className="stack notification-preferences" onSubmit={event=>{
        event.preventDefault();
        if (!dirty || !canManage || busy || task.busy) return;
        void task.run(async () => {
          const updated = await send<PushDevice>(devicePath(device.id),'PATCH',pushUpdateSchema,
            {version:saved.version,kinds:draft});
          setSaved(updated);
          setDraft(updated.kinds);
        },'workspace.saved');
      }}>
        <fieldset disabled={!canManage || busy || task.busy} aria-label={t('notifications.push.types')}>
          <div className="notification-event-settings">
            {notificationKinds.map(kind=><label key={kind}>
              <input type="checkbox" checked={draft.includes(kind)}
                onChange={event=>change(kind,event.target.checked)}/>
              {t(`notifications.event.${kind}`)}
            </label>)}
          </div>
        </fieldset>
        <Notice error={task.error === 'CONFLICT' ? 'PUSH_DEVICE_CHANGED' : task.error} success={task.success}/>
        {canManage && <div className="button-row">
          {task.error === 'CONFLICT'
            ? <button type="button" className="btn" onClick={reload}>{t('notifications.push.reload')}</button>
            : <button type="submit" className="btn primary" disabled={!dirty || busy || task.busy}>{t('workspace.save')}</button>}
        </div>}
      </form>
    </details>
  </>;
}
