import {useState} from 'react';
import {pluginStorageQuotaSchema,type PluginStorageQuota} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {Input,Loading,Notice} from '../../ui/components';
import {useResource,useTask} from '../../ui/hooks';
import {IssueDialog} from '../issues/common';
import {adminPath,type Installation} from './admin-api';

export function StorageQuotaButton({installation,disabled}:{installation:Installation;disabled?:boolean}) {
  const {t}=useText();
  const [open,setOpen]=useState(false);
  return <>
    <button className="btn" type="button" disabled={disabled} onClick={()=>setOpen(true)}>{t('plugins.storageQuotas')}</button>
    {open && <StorageQuotas installation={installation} close={()=>setOpen(false)}/>}
  </>;
}

function StorageQuotas({installation,close}:{installation:Installation;close:()=>void}) {
  const {t}=useText();
  const path=adminPath+'/'+installation.key+'/storage-quota';
  const saved=useResource<PluginStorageQuota>(path);
  return <IssueDialog title={t('plugins.storageQuotas')} close={close}>
    {saved.data ? <QuotaForm key={saved.data.revision} settings={saved.data} path={path} close={close}/>
      :saved.error?<Notice error={saved.error}/>:<Loading/>}
  </IssueDialog>;
}

function QuotaForm({settings,path,close}:{settings:PluginStorageQuota;path:string;close:()=>void}) {
  const {t}=useText();
  const task=useTask();
  const [bytes,setBytes]=useState(String(settings.bytes));
  const [sql,setSql]=useState(String(settings.sqlBytes));
  const [saved,setSaved]=useState(settings);
  const values=pluginStorageQuotaSchema.safeParse({
    bytes:bytes.trim()?Number(bytes):NaN,sqlBytes:sql.trim()?Number(sql):NaN,revision:saved.revision,
  });
  const changed=values.success && (values.data.bytes!==saved.bytes || values.data.sqlBytes!==saved.sqlBytes);
  return <form className="stack plugin-updates" onSubmit={event=>{
    event.preventDefault();
    if (!values.success || !changed) return;
    void task.run(async()=>{
      const next=await send<PluginStorageQuota>(path,'PUT',pluginStorageQuotaSchema,values.data);
      setSaved(next);
      setBytes(String(next.bytes));
      setSql(String(next.sqlBytes));
    },'plugins.storageQuotasSaved');
  }}>
    <p className="muted">{t('plugins.storageQuotasHelp')}</p>
    <Input label={t('plugins.storageQuotaBytes')} value={bytes} pattern="[0-9]+" inputMode="numeric"
      required onChange={event=>setBytes(event.target.value)} disabled={task.busy}/>
    <Input label={t('plugins.storageQuotaSqlBytes')} value={sql} pattern="[0-9]+" inputMode="numeric"
      required onChange={event=>setSql(event.target.value)} disabled={task.busy}/>
    <Notice {...task}/>
    <div className="button-row">
      <button className="btn primary" disabled={!changed || task.busy}>{t('workspace.save')}</button>
      <button type="button" className="btn" onClick={close}>{t('workspace.close')}</button>
    </div>
  </form>;
}
