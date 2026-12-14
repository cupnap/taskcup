import {useState} from 'react';
import {Link} from 'react-router-dom';
import {auditAreaSchema,auditCoverageSchema,auditSettingsSchema,type AuditSettings as AuditSettingsData} from '@taskcup/shared';
import {getFile,send} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Field,Loading,Notice,Title} from '../../ui/components';
import {useResource,useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';

const auditPath = '/admin/audit';
const settingsPath = auditPath+'/settings';
const formats = ['csv','json','jsonl'] as const;

export function AuditExport({query}:{query:string}) {
  const {t} = useText();
  const [truncated,setTruncated] = useState(false);
  const task = useTask();
  return <form className="panel audit-export" onSubmit={event=>{
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const format = data.get('format');
    if (typeof format!=='string') return;
    const params = new URLSearchParams(query);
    params.set('format',format);
    setTruncated(false);
    void task.run(async()=>{
      const {body,headers} = await getFile(auditPath+'/export?'+params);
      const url = URL.createObjectURL(body);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'taskcup-audit.'+format;
      link.click();
      setTimeout(()=>URL.revokeObjectURL(url),5000);
      setTruncated(headers.get('X-Taskcup-Export-Truncated')==='true');
    },'integrations.exportReady');
  }}>
    <h2>{t('integrations.exportAudit')}</h2>
    <Field label={t('integrations.exportFormat')}><select name="format">
      {formats.map(format=><option key={format} value={format}>{format.toUpperCase()}</option>)}
    </select></Field>
    <button className="btn" disabled={task.busy}><Icon name="download"/>{t('integrations.exportDownload')}</button>
    <Notice error={task.error} success={task.success}/>
    {truncated && <p className="notice warning" role="status">{t('integrations.exportTruncated')}</p>}
  </form>;
}

export function AuditSettingsLink() {
  const {t} = useText();
  const {user} = useSession();
  return user?.actions?.includes('audit.manage') ? <Link to={settingsPath} className="btn">
    <Icon name="settings"/>{t('integrations.auditSettings')}
  </Link> : null;
}

function AuditCoverageForm({settings,onRefresh,canEdit,canWebhook}:{
  settings:AuditSettingsData;onRefresh:()=>void;canEdit:boolean;canWebhook:boolean;
}) {
  const {t} = useText();
  const [draft,set] = useState(settings);
  const [baseline,setBaseline] = useState(settings);
  const task = useTask();
  const dirty = draft.streamEnabled!==baseline.streamEnabled ||
    auditAreaSchema.options.some(area=>draft.coverage[area]!==baseline.coverage[area]);
  return <form className="audit-settings" onSubmit={event=>{
    event.preventDefault();
    if (!canEdit || task.busy || !dirty) return;
    void task.run(async()=>{
      const updated = await send<AuditSettingsData>(settingsPath,'PUT',auditSettingsSchema,draft);
      setBaseline(updated);
      set(updated);
    },'workspace.saved');
  }}>
    <section className="panel" aria-labelledby="audit-coverage">
      <h2 id="audit-coverage">{t('integrations.coverage')}</h2>
      <p className="audit-help muted">{t('integrations.coverageHelp')} {t('integrations.coverageHistory')}</p>
      <div className="audit-coverage">
        {auditAreaSchema.options.map(area=><Field key={area} label={t(`integrations.area.${area}`)}>
          <select value={draft.coverage[area]} disabled={!canEdit || task.busy} onChange={event=>{
            const level = auditCoverageSchema.parse(event.target.value);
            set(current=>({...current,coverage:{...current.coverage,[area]:level}}));
          }}>
            {auditCoverageSchema.options.map(level=><option key={level} value={level}>{t(`integrations.coverage.${level}`)}</option>)}
          </select>
        </Field>)}
      </div>
    </section>
    <section className="panel" aria-labelledby="audit-stream">
      <h2 id="audit-stream">{t('integrations.auditStream')}</h2>
      <label className="audit-check"><input type="checkbox" checked={draft.streamEnabled} disabled={!canEdit || task.busy}
        onChange={event=>set({...draft,streamEnabled:event.target.checked})}/>{t('integrations.streamEnable')}</label>
      <p className="audit-help muted">{t('integrations.streamHelp')}</p>
      {canWebhook && <Link to="/admin/webhooks" className="btn"><Icon name="broadcast"/>{t('webhooks.title')}</Link>}
    </section>
    {task.error==='CONFLICT' ? <p className="notice error" role="alert">{t('integrations.auditConflict')}</p> :
      <Notice error={task.error} success={task.success}/>}
    {canEdit && <div className="button-row">
      <button className="btn primary" disabled={task.busy || !dirty || task.error==='CONFLICT'}>{t('workspace.save')}</button>
      {task.error==='CONFLICT' && <button className="btn" type="button" onClick={onRefresh}>{t('integrations.auditReload')}</button>}
    </div>}
  </form>;
}

export function AuditSettings() {
  const {t} = useText();
  const {user} = useSession();
  const allowed = !!user?.actions?.includes('audit.view');
  const canEdit = !!user?.actions?.includes('audit.manage');
  const canWebhook = !!user?.actions?.includes('webhook.manage');
  const settings = useResource<AuditSettingsData>(allowed ? settingsPath : null);
  return <>
    <Title title={t('integrations.auditSettings')}><Link to={auditPath} className="btn"><Icon name="audit"/>{t('integrations.audit')}</Link></Title>
    <Notice error={allowed ? settings.error : 'FORBIDDEN'}/>
    {allowed && !settings.data && !settings.error && <Loading/>}
    {settings.data && <AuditCoverageForm key={settings.data.version} settings={settings.data} canEdit={canEdit} canWebhook={canWebhook}
      onRefresh={settings.refresh}/>}
  </>;
}
