import {useState,type ReactNode} from 'react';
import {Link} from 'react-router-dom';
import {detectionSettingsSchema,type DetectionCapabilities,type DetectionSettings,type User} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Field,Input,Loading,Notice,Title} from '../../ui/components';
import {usePages,useResource,useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {detectionPath} from './Alerts';

const path = detectionPath+'/settings';
const settingsNumbers = ['windowMinutes','loginThreshold','deleteThreshold','exportThreshold','permissionThreshold'] as const;
const maximum = {windowMinutes:1440,loginThreshold:1000,deleteThreshold:1000,exportThreshold:1000000,permissionThreshold:1000};
const formNumbers = [...settingsNumbers,'mailHourlyLimit','ocrDailyLimit'] as const;

function Recipients({ids,onChange,canEdit,disabled,children}:{
  ids:string[];onChange:(ids:string[])=>void;canEdit:boolean;disabled:boolean;children:ReactNode;
}) {
  const {t} = useText();
  const [query,setQuery] = useState('');
  const [selected,setSelected] = useState('');
  const [added,setAdded] = useState(new Map<string,string>());
  const existing = usePages<User>(ids.length ? '/users' : null);
  const nameSearch = query.trim();
  const results = usePages<User>(!canEdit ? null : nameSearch ? '/users?'+new URLSearchParams({q:nameSearch}) : '/users');
  const candidates = results.items.filter(user=>user.active && user.sysadmin && !user.serviceAccount && !ids.includes(user.id));
  const known = new Map([...existing.items,...results.items].map(user=>[user.id,user.name]));
  for (const [id,name] of added) known.set(id,name);
  return <section className="panel" aria-labelledby="detect-recipients">
    <h2 id="detect-recipients">{t('security-detect.recipients')}</h2>
    <p className="muted detect-help">{t('security-detect.recipientHint')}</p>
    {children}
    {ids.length ? <ul className="detect-recipients">{ids.map(id=>{
      const name = known.get(id) ?? id;
      return <li key={id}>
        <span>{name}</span>
        {canEdit && <button type="button" className="icon-btn" disabled={disabled} aria-label={t('security-detect.removeRecipient',{name})}
          onClick={()=>onChange(ids.filter(current=>current!==id))}><Icon name="close"/></button>}
      </li>;
    })}</ul> : <p className="muted">{t('security-detect.noRecipients')}</p>}
    {canEdit && <div className="detect-recipient-fields">
      <Input label={t('security-detect.findRecipient')} type="search" maxLength={120} value={query}
        disabled={disabled} onChange={event=>{setQuery(event.target.value);setSelected('');}}/>
      <Field label={t('security-detect.recipient')}><select value={selected} disabled={disabled} onChange={event=>setSelected(event.target.value)}>
        <option value="">{t('security-detect.chooseRecipient')}</option>
        {candidates.map(user=><option key={user.id} value={user.id}>{user.name}</option>)}
      </select></Field>
      <button type="button" className="btn" disabled={disabled || !selected || ids.length>=50 || ids.includes(selected)} onClick={()=>{
        const person = candidates.find(item=>item.id===selected);
        if (!person) return;
        setAdded(current=>new Map(current).set(person.id,person.name));
        onChange([...ids,person.id]);
        setSelected('');
      }}><Icon name="plus"/>{t('security-detect.addRecipient')}</button>
      {results.hasMore && <button type="button" className="text-btn" onClick={results.more} disabled={results.busy}>
        {t('projects.moreUsers')}
      </button>}
      <Notice error={results.error}/>
      {results.loaded && !candidates.length && <small role="status">{t('security-detect.noCandidates')}</small>}
    </div>}
  </section>;
}

function DetectionSettingsForm({settings,canEdit,canWebhook,refresh}:{
  settings:DetectionSettings;canEdit:boolean;canWebhook:boolean;refresh:()=>void;
}) {
  const {t} = useText();
  const [saved,setSaved] = useState(settings);
  const [enabled,setEnabled] = useState(settings.enabled);
  const [dlpEnabled,setDlp] = useState(settings.dlpEnabled);
  const [alertOnPartialScan,setAlertOnPartialScan] = useState(settings.alertOnPartialScan);
  const [ocrEnabled,setOcr] = useState(settings.ocrEnabled);
  const capabilities = useResource<DetectionCapabilities>(detectionPath+'/capabilities');
  const [recipientIds,setRecipients] = useState(settings.recipientIds);
  const task = useTask();
  const disabled = !canEdit || task.busy;
  return <form className="detect-settings" onSubmit={event=>{
    event.preventDefault();
    if (disabled) return;
    const data = new FormData(event.currentTarget);
    const input = {version:saved.version,enabled,dlpEnabled,alertOnPartialScan,ocrEnabled,recipientIds,
      ...Object.fromEntries(formNumbers.map(key=>[key,Number(data.get(key))]))};
    void task.run(async()=>setSaved(await send<DetectionSettings>(path,'PUT',detectionSettingsSchema,input)),'workspace.saved');
  }}>
    <section className="panel" aria-labelledby="detect-detectors">
      <h2 id="detect-detectors">{t('security-detect.detectors')}</h2>
      <div className="detect-switches">
        <label><input type="checkbox" checked={enabled} disabled={disabled}
          onChange={event=>setEnabled(event.target.checked)}/>{t('security-detect.enabled')}</label>
        <label><input type="checkbox" checked={dlpEnabled} disabled={disabled}
          onChange={event=>setDlp(event.target.checked)} aria-describedby="detect-dlp-hint"/>{t('security-detect.dlpEnabled')}</label>
        <label><input type="checkbox" checked={alertOnPartialScan} disabled={disabled}
          onChange={event=>setAlertOnPartialScan(event.target.checked)}/>{t('security-detect.alertOnPartialScan')}</label>
      </div>
      <p className="muted detect-help" id="detect-dlp-hint">{t('security-detect.dlpHelp')}</p>
    </section>
    <section className="panel" aria-labelledby="detect-ocr">
      <h2 id="detect-ocr">{t('security-detect.ocr')}</h2>
      <div className="detect-switches">
        <label><input type="checkbox" checked={ocrEnabled} disabled={disabled}
          onChange={event=>setOcr(event.target.checked)} aria-describedby="detect-ocr-hint"/>{t('security-detect.ocrEnabled')}</label>
      </div>
      <p className="muted detect-help" id="detect-ocr-hint">{t('security-detect.ocrHelp')}</p>
      {capabilities.data && !capabilities.data.ocr && <p className="notice" role="status">{t('security-detect.ocrServiceMissing')}</p>}
      <div className="detect-limit">
        <Input label={t('security-detect.ocrDailyLimit')} type="number" name="ocrDailyLimit" min={1} max={100000} step={1} required
          defaultValue={settings.ocrDailyLimit} disabled={disabled}/>
      </div>
    </section>
    <section className="panel" aria-labelledby="detect-geoip">
      <h2 id="detect-geoip">{t('security-detect.geoip')}</h2>
      {capabilities.data && <p className="muted detect-help">{t(capabilities.data.geoip ? 'security-detect.geoipOn' : 'security-detect.geoipOff')}</p>}
    </section>
    <section className="panel" aria-labelledby="detect-thresholds">
      <h2 id="detect-thresholds">{t('security-detect.thresholds')}</h2>
      <p className="muted detect-help">{t('security-detect.thresholdsHelp')}</p>
      <div className="detect-thresholds">
        {settingsNumbers.map(key=><Input key={key} label={t(`security-detect.${key}`)} type="number" name={key}
          min={key==='loginThreshold'?2:1} max={maximum[key]} step={1} required defaultValue={settings[key]}
          disabled={disabled}/>)}
      </div>
    </section>
    <Recipients ids={recipientIds} onChange={setRecipients} canEdit={canEdit} disabled={disabled}>
      <div className="detect-limit">
        <Input label={t('security-detect.mailHourlyLimit')} type="number" name="mailHourlyLimit" min={1} max={1000} step={1} required
          defaultValue={settings.mailHourlyLimit} disabled={disabled} hint="security-detect.mailHelp"/>
      </div>
    </Recipients>
    <section className="panel" aria-labelledby="detect-delivery">
      <h2 id="detect-delivery">{t('security-detect.integrations')}</h2>
      <p className="muted detect-help">{t('security-detect.integrationsHelp')}</p>
      {canWebhook && <Link className="btn" to="/admin/webhooks"><Icon name="broadcast"/>{t('webhooks.title')}</Link>}
    </section>
    {task.error==='CONFLICT' ? <p className="notice error" role="alert">{t('security-detect.conflict')}</p> :
      task.error==='NOT_FOUND' ? <p className="notice error" role="alert">{t('security-detect.recipientUnavailable')}</p> :
        <Notice error={task.error} success={task.success}/>}
    {canEdit && <div className="button-row">
      <button className="btn primary" disabled={task.busy || task.error==='CONFLICT'}>{t('workspace.save')}</button>
      {task.error==='CONFLICT' && <button className="btn" type="button" onClick={refresh}>{t('integrations.auditReload')}</button>}
    </div>}
  </form>;
}

export function DetectionSettingsPage() {
  const {t} = useText();
  const {user} = useSession();
  const allowed = !!user?.actions?.includes('security-detect.view');
  const canEdit = !!user?.actions?.includes('security-detect.manage');
  const canWebhook = !!user?.actions?.includes('webhook.manage');
  const settings = useResource<DetectionSettings>(allowed ? path : null);
  return <div className="detect-page">
    <Title title={t('security-detect.settings')}><Link to={detectionPath} className="btn">
      <Icon name="shield"/>{t('security-detect.back')}
    </Link></Title>
    <Notice error={allowed ? settings.error : 'FORBIDDEN'}/>
    {allowed && !settings.data && !settings.error && <Loading/>}
    {settings.data && <DetectionSettingsForm key={settings.data.version} settings={settings.data} canEdit={canEdit}
      canWebhook={canWebhook} refresh={settings.refresh}/>}
  </div>;
}
