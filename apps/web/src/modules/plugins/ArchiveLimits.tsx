import { useState } from 'react';
import { pluginArchiveHardLimit, pluginArchiveLimitsSchema, type PluginArchiveLimits } from '@taskcup/shared';
import { send } from '../../client';
import { useText } from '../../i18n';
import { Input, Loading, Notice } from '../../ui/components';
import { useResource, useTask } from '../../ui/hooks';
import { IssueDialog } from '../issues/common';
import { adminPath } from './admin-api';

const path=adminPath+'/archives/limits';

export function ArchiveLimitsButton() {
  const {t}=useText();
  const [open,setOpen]=useState(false);
  return <>
    <button className="btn" type="button" onClick={()=>setOpen(true)}>{t('plugins.archiveLimits')}</button>
    {open && <ArchiveLimits close={()=>setOpen(false)}/>}
  </>;
}

function ArchiveLimits({close}:{close:()=>void}) {
  const {t}=useText();
  const limits=useResource<PluginArchiveLimits>(path);
  const task=useTask();
  return <IssueDialog title={t('plugins.archiveLimits')} close={()=>{if (!task.busy) close();}}>
    <Notice error={task.error??limits.error}/>
    {!limits.data && !limits.error && <Loading/>}
    {limits.data && <form className="stack" key={limits.data.revision} onSubmit={event=>{
      event.preventDefault();
      const values=new FormData(event.currentTarget);
      void task.run(async()=>{
        await send(path,'PATCH',pluginArchiveLimitsSchema,{
          revision:limits.data!.revision,archiveBytes:Number(values.get('archiveBytes')),
          stagedPerOwner:Number(values.get('stagedPerOwner')),
        });
        close();
      });
    }}>
      <p className="muted">{t('plugins.archiveLimitScope')}</p>
      <Input label={t('plugins.archiveLimitBytes')} name="archiveBytes" type="number" min={65536} max={pluginArchiveHardLimit}
        required defaultValue={limits.data.archiveBytes} data-initial-focus/>
      <Input label={t('plugins.archiveLimitOwner')} name="stagedPerOwner" type="number" min={1} max={100}
        required defaultValue={limits.data.stagedPerOwner}/>
      <div className="button-row">
        <button className="btn primary" disabled={task.busy}>{t('workspace.save')}</button>
        <button className="btn" type="button" disabled={task.busy} onClick={close}>{t('workspace.cancel')}</button>
        {task.error==='PLUGIN_ARCHIVE_LIMITS_CHANGED' && <button className="btn" type="button" onClick={()=>{
          task.clear();
          limits.refresh();
        }}>{t('plugins.refresh')}</button>}
      </div>
    </form>}
  </IssueDialog>;
}
