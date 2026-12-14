import { useState } from 'react';
import { pluginUpdateSettingsPatchSchema, pluginUpdateSettingsSchema } from '@taskcup/shared';
import { send } from '../../client';
import { useText } from '../../i18n';
import { Input, Loading, Notice } from '../../ui/components';
import { useResource, useTask } from '../../ui/hooks';
import { IssueDialog } from '../issues/common';
import { adminPath, type Installation } from './admin-api';

type Settings=ReturnType<typeof pluginUpdateSettingsSchema.parse>;
export function UpdateSettings({installation,close}:{installation:Installation;close:()=>void}) {
  const {t}=useText();
  const path=adminPath+'/'+installation.key+'/updates';
  const saved=useResource<Settings>(path);
  return <IssueDialog title={t('plugins.autoUpdates')} close={close}>
    {saved.data ? <UpdateForm installation={installation} settings={saved.data} path={path} close={close}/>
      : saved.error?<Notice error={saved.error}/>:<Loading/>}
  </IssueDialog>;
}

function UpdateForm({installation,settings,path,close}:{
  installation:Installation;settings:Settings;path:string;close:()=>void;
}) {
  const {t,date}=useText();
  const task=useTask();
  const [enabled,setEnabled]=useState(settings.enabled);
  const [saved,setSaved]=useState(settings);
  const configured=!!saved.url;
  return <form className="stack plugin-updates" onSubmit={event=>{
    event.preventDefault();
    void task.run(async()=>{
      const next=await send<Settings>(path,'PATCH',pluginUpdateSettingsPatchSchema,{
        revision:saved.revision,expectedVersion:installation.manifest.version,enabled,
      });
      setSaved(next);
      setEnabled(next.enabled);
    },'plugins.updateSettingsSaved');
  }}>
    <p className="muted">{t('plugins.autoUpdatesHelp')}</p>
    <label className="plugin-update-toggle">
      <input type="checkbox" checked={enabled} onChange={event=>setEnabled(event.target.checked)} disabled={task.busy || !configured}/>
      {t('plugins.autoUpdatesEnabled')}
    </label>
    {configured && <Input dir="ltr" label={t('plugins.updateArchiveUrl')} value={saved.url??''} readOnly/>}
    <p className="muted">{t('plugins.updateSourceHelp')}</p>
    {saved.publicKeyFingerprint && <div className="plugin-fingerprint">
      <span>{t('plugins.updatePublicKeyFingerprint')}</span>
      <code dir="ltr">{saved.publicKeyFingerprint}</code>
    </div>}
    {saved.lastCheckedAt && <p>{t('plugins.updateLastChecked',{date:date(saved.lastCheckedAt)})}</p>}
    <Notice error={saved.errorCode??undefined}/>
    <Notice {...task}/>
    <div className="button-row">
      {configured && <button className="btn primary" disabled={task.busy || enabled===saved.enabled}>{t('workspace.save')}</button>}
      <button type="button" className="btn" onClick={close}>{t('workspace.close')}</button>
    </div>
  </form>;
}
