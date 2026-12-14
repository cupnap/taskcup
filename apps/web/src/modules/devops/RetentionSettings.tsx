import { useState } from 'react';
import { devopsRetentionSettingsSchema, type DevopsRetentionSettings } from '@taskcup/shared';
import { send } from '../../client';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Input, Loading, Notice, Title } from '../../ui/components';
import { useResource, useTask } from '../../ui/hooks';

const path = '/admin/devops-retention';

export function RetentionSettings() {
  const {t} = useText();
  const {user} = useSession();
  const allowed = user?.actions?.includes('devops.retention.manage');
  const resource = useResource<DevopsRetentionSettings>(allowed ? path : null);
  return <>
    <Title title={t('devops.retentionTitle')}/>
    {!allowed ? <Notice error="FORBIDDEN"/> : resource.error ? <section className="panel">
      <Notice error={resource.error}/>
      <button type="button" className="btn" onClick={resource.refresh}>{t('workspace.retry')}</button>
    </section> : resource.data ? <PolicyForm key={resource.data.version} initial={resource.data} reload={resource.refresh}/> : <Loading/>}
  </>;
}

function PolicyForm({initial,reload}: {initial:DevopsRetentionSettings;reload:()=>void}) {
  const {t} = useText();
  const task = useTask();
  const [policy,setPolicy] = useState(initial);
  const [days,setDays] = useState(String(initial.days));
  const draft = devopsRetentionSettingsSchema.safeParse({version:policy.version,days:Number(days)});
  return <form className="panel site-settings-panel devops-retention-policy" onSubmit={event=>{
    event.preventDefault();
    if (draft.success) void task.run(async ()=>{
      const saved = await send<DevopsRetentionSettings>(path,'PUT',devopsRetentionSettingsSchema,draft.data);
      setPolicy(saved);
      setDays(String(saved.days));
    },'workspace.saved');
  }}>
    <Input label={t('devops.retentionDays')} hint="devops.retentionHint" value={days}
      onChange={event=>setDays(event.target.value)} type="number" min={1} max={3650} required/>
    {task.error==='DEVOPS_RETENTION_STALE' ? <>
      <p role="alert" className="notice error">{t('devops.retentionStale')}</p>
      <button className="btn" type="button" onClick={reload}>{t('devops.refresh')}</button>
    </> : <Notice error={task.error} success={task.success}/>}
    <div className="site-settings-actions">
      <button className="btn primary" type="submit" disabled={!draft.success || draft.data.days===policy.days || task.busy}>
        {t('workspace.save')}
      </button>
    </div>
  </form>;
}
