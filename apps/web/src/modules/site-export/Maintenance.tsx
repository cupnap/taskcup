import { useEffect, useRef, useState, type FormEvent } from 'react';
import { siteMaintenanceSettingsSchema, type SiteMaintenanceSettings } from '@taskcup/shared';
import { command, send } from '../../client';
import { useText } from '../../i18n';
import { Field, Loading, Logo, Notice } from '../../ui/components';
import { useResource, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { siteExportPath } from './Backups';

export const maintenancePath = siteExportPath + '/maintenance';
const publicStatusPath = '/site-maintenance';
const bannerPolling = {interval:30_000};
type Maintenance = Pick<SiteMaintenanceSettings,'enabled'|'message'>;

function MaintenanceMessage({message}:{message?:string}) {
  const {t} = useText();
  return <p className="site-export-message">
    <Icon name="warning"/>
    <span>{message?.trim() || t('site-export.maintenanceDefault')}</span>
  </p>;
}

export function MaintenanceAnnouncement() {
  const {data,refresh} = useResource<Maintenance>(publicStatusPath,bannerPolling);
  useEffect(()=>{
    window.addEventListener('taskcup:site-maintenance-updated',refresh);
    return ()=>window.removeEventListener('taskcup:site-maintenance-updated',refresh);
  },[refresh]);
  return data?.enabled ? <div className="site-export-announcement" role="status">
    <MaintenanceMessage message={data.message}/>
  </div> : null;
}

export function MaintenanceUnavailable({retry}:{retry:()=>void}) {
  const {t} = useText();
  const {data} = useResource<Maintenance>(publicStatusPath);
  const heading = useRef<HTMLHeadingElement>(null);
  const task = useTask();
  useEffect(()=>heading.current?.focus(),[]);
  return <main className="site-export-blocked">
    <Logo/>
    <section className="panel site-export-panel" aria-labelledby="site-export-unavailable">
      <h1 id="site-export-unavailable" ref={heading} tabIndex={-1}>{t('site-export.maintenance')}</h1>
      <MaintenanceMessage message={data?.message}/>
      <Notice {...task}/>
      <div className="button-row">
        <button className="btn primary" type="button" onClick={retry}>{t('workspace.retry')}</button>
        <button className="btn" type="button" disabled={task.busy} onClick={()=>void task.run(async ()=>{
          await command('/auth/logout');
          window.location.assign('/login');
        })}>{t('site-export.maintenanceSignIn')}</button>
      </div>
    </section>
  </main>;
}

function MaintenanceForm({initial,reload}:{initial:SiteMaintenanceSettings;reload:()=>void}) {
  const {t} = useText();
  const [saved,setSaved] = useState(initial);
  const [draftMessage,setDraftMessage] = useState(initial.message);
  const [enabled,setEnabled] = useState(initial.enabled);
  const task = useTask();

  function save(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void task.run(async ()=>{
      const next = await send<SiteMaintenanceSettings>(maintenancePath,'PUT',siteMaintenanceSettingsSchema,{
        enabled,message:draftMessage,revision:saved.revision,
      });
      setSaved(next);
      window.dispatchEvent(new Event('taskcup:site-maintenance-updated'));
    },'site-export.maintenanceSaved');
  }

  return <div className="site-export-layout site-export-maintenance">
    <form className="panel site-export-panel" aria-label={t('site-export.maintenance')} onSubmit={save}>
      <label className="site-export-check">
        <input type="checkbox" checked={enabled} onChange={event=>setEnabled(event.currentTarget.checked)}/>
        {t('site-export.maintenanceSwitch')}
      </label>
      <Field label={t('site-export.maintenanceMessage')} hint="site-export.maintenanceHelp">
        <textarea rows={5} maxLength={500} value={draftMessage} onChange={event=>setDraftMessage(event.currentTarget.value)}/>
      </Field>
      <Notice {...task}/>
      <div className="button-row">
        <button className="btn primary" disabled={task.busy}>{t('site-export.maintenanceSave')}</button>
        {task.error==='SITE_EXPORT_STALE_SETTINGS' && <button className="btn" type="button" onClick={reload}>{t('workspace.retry')}</button>}
      </div>
    </form>
    <section className="panel site-export-panel" aria-labelledby="site-export-preview">
      <h2 id="site-export-preview">{t('site-export.maintenancePreview')}</h2>
      <MaintenanceMessage message={draftMessage}/>
    </section>
  </div>;
}

export function MaintenanceSettings() {
  const {t} = useText();
  const settings = useResource<SiteMaintenanceSettings>(maintenancePath);
  return <>
    <p className="site-export-intro muted">{t('site-export.maintenanceIntro')}</p>
    {settings.data ? <MaintenanceForm key={settings.data.revision} initial={settings.data} reload={settings.refresh}/>
      : settings.error ? <div className="panel site-export-panel">
        <Notice error={settings.error}/>
        <button className="btn" type="button" onClick={settings.refresh}>{t('workspace.retry')}</button>
      </div> : <Loading/>}
  </>;
}
