import { useState } from 'react';
import { pluginWebTriggerUrlInputSchema } from '@taskcup/shared';
import { send } from '../../client';
import { useText } from '../../i18n';
import { Field, Input, Notice } from '../../ui/components';
import { useTask } from '../../ui/hooks';
import { IssueDialog } from '../issues/common';
import { adminPath, type Installation } from './admin-api';

export function WebTriggersButton({installation}:{installation:Installation}) {
  const {t}=useText();
  const [open,setOpen]=useState(false);
  const {manifest}=installation;
  const triggers=manifest.kind==='remote'?manifest.triggers?.web:undefined;
  if (!triggers?.length) return null;
  return <>
    <button className="btn" type="button" disabled={!installation.enabled || !!installation.errorCode}
      onClick={()=>setOpen(true)}>{t('plugins.webTriggers')}</button>
    {open && <WebTriggers installation={installation} keys={triggers.map(trigger=>trigger.key)} close={()=>setOpen(false)}/>}
  </>;
}

function WebTriggers({installation,keys,close}:{installation:Installation;keys:string[];close:()=>void}) {
  const {t}=useText();
  const [key,setKey]=useState(keys[0]!);
  const [url,setUrl]=useState<string>();
  const [rotate,setRotate]=useState(false);
  const task=useTask();
  return <IssueDialog title={t('plugins.webTriggers')} close={()=>{if (!task.busy) close();}}>
    <form className="stack" onSubmit={event=>{
      event.preventDefault();
      void task.run(async()=>{
        const path=adminPath+'/'+installation.key+'/web-urls/'+key;
        const supplied=await send<{url:string}>(path,'POST',pluginWebTriggerUrlInputSchema,{
          rotate,expectedVersion:installation.manifest.version,
        });
        setUrl(supplied.url);
        setRotate(false);
      });
    }}>
      <Field label={t('plugins.webTriggerName')}>
        <select value={key} disabled={task.busy} data-initial-focus onChange={event=>{
          setKey(event.currentTarget.value);
          setUrl(undefined);
          setRotate(false);
          task.clear();
        }}>
          {keys.map(name=><option key={name} value={name}>{name}</option>)}
        </select>
      </Field>
      <label className="checkbox"><input type="checkbox" checked={rotate} disabled={task.busy}
        onChange={event=>setRotate(event.currentTarget.checked)}/>{t('plugins.webTriggerRotate')}</label>
      {url && <>
        <Input label={t('plugins.webTriggerUrl')} value={url} readOnly onFocus={event=>event.currentTarget.select()}/>
        <p className="muted">{t('plugins.webTriggerOnce')}</p>
      </>}
      <Notice {...task}/>
      <div className="button-row">
        <button className="btn primary" disabled={task.busy}>{t('plugins.webTriggerCreate')}</button>
        <button className="btn" type="button" disabled={task.busy} onClick={close}>{t('workspace.cancel')}</button>
      </div>
    </form>
  </IssueDialog>;
}
