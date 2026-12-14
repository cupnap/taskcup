import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  siteBackupFormatSchema, siteBackupRequestSchema, siteBackupScheduleInputSchema, siteRestoreRequestSchema, siteRestoreSchema,
  siteRestoreUploadChunkBytes, siteRestoreUploadSchema, siteRestoreUploadStartSchema,
  type SiteBackup, type SiteBackupSchedule, type SiteRestore,
} from '@taskcup/shared';
import { command, RequestError, send } from '../../client';
import { useText } from '../../i18n';
import { Badge, EmptyState, Field, Loading, Notice } from '../../ui/components';
import { FilePicker } from '../../ui/FilePicker';
import { usePages, useResource, useTask } from '../../ui/hooks';
import { newId } from '../../ui/id';
import { Icon } from '../../ui/icon';
import { IssueDialog } from '../issues/common';

export const siteExportPath = '/admin/site-export';
const backupPath = siteExportPath + '/backups';
const schedulePath = siteExportPath + '/schedule';
const restoreUploads = siteExportPath + '/restores/uploads';
const historyPolling = {interval:12_000};
const restorePolling = {interval:2_000,until:(job:SiteRestore|undefined)=>job?.state==='completed' || job?.state==='failed'};
const archiveCommands = {
  backup:'make backup BACKUP_FILE=/path/backup.tar.gz BACKUP_FORMAT=native',
  verify:'make verify-backup BACKUP_FILE=/path/backup.tar.gz',
  restore:'make restore BACKUP_FILE=/path/backup.tar.gz RESTORE_CONFIRM=1',
  start:'make up',
  sandbox:'make restore-sandbox BACKUP_FILE=/path/backup.tar.gz SITE_SANDBOX=1 RESTORE_CONFIRM=1',
};

function BackupFormat({initial}:{initial:SiteBackup['format']}) {
  const {t} = useText();
  return <Field label={t('site-export.format')}>
    <select name="format" defaultValue={initial}>
      {siteBackupFormatSchema.options.map(format=><option key={format} value={format}>{t(`site-export.format.${format}`)}</option>)}
    </select>
  </Field>;
}

function CreateBackup({refresh}:{refresh:()=>void}) {
  const {t} = useText();
  const task = useTask();
  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const {format} = Object.fromEntries(new FormData(event.currentTarget));
    void task.run(async ()=>{
      await send(backupPath,'POST',siteBackupRequestSchema,{format});
      refresh();
    },'site-export.queued');
  }
  return <form className="panel site-export-panel" onSubmit={submit} aria-labelledby="site-export-create">
    <h2 id="site-export-create">{t('site-export.manual')}</h2>
    <p className="muted">{t('site-export.manualHelp')}</p>
    <BackupFormat initial="native"/>
    <Notice {...task}/>
    <button className="btn primary" disabled={task.busy}>{t('site-export.queue')}</button>
  </form>;
}

function ScheduleForm({initial,reload}:{initial:SiteBackupSchedule;reload:()=>void}) {
  const {date,t} = useText();
  const task = useTask();
  const [settings,setSettings] = useState(initial);
  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void task.run(async ()=>{
      const saved = await send<SiteBackupSchedule>(schedulePath,'PUT',siteBackupScheduleInputSchema,{
        revision:settings.revision,
        enabled:data.has('enabled'),
        format:data.get('format'),
        intervalHours:Number(data.get('intervalHours')),
        retentionDays:Number(data.get('retentionDays')),
      });
      setSettings(saved);
    },'site-export.scheduleSaved');
  }
  return <form className="panel site-export-panel" onSubmit={submit} aria-labelledby="site-export-schedule">
    <h2 id="site-export-schedule">{t('site-export.schedule')}</h2>
    <label className="site-export-check">
      <input type="checkbox" name="enabled" defaultChecked={settings.enabled}/>
      {t('site-export.scheduleEnabled')}
    </label>
    <div className="site-export-fields">
      <Field label={t('site-export.interval')}>
        <input name="intervalHours" type="number" min={1} max={720} step={1} defaultValue={settings.intervalHours} required/>
      </Field>
      <Field label={t('site-export.retention')}>
        <input name="retentionDays" type="number" min={1} max={3650} step={1} defaultValue={settings.retentionDays} required/>
      </Field>
    </div>
    <BackupFormat initial={settings.format}/>
    <p className="muted">{t('site-export.scheduleHelp')}</p>
    {settings.nextRunAt ? <dl className="site-export-next-run">
      <dt>{t('site-export.nextRun')}</dt><dd><time dateTime={settings.nextRunAt}>{date(settings.nextRunAt)}</time></dd>
    </dl> : <p className="muted">{t('site-export.noRun')}</p>}
    <Notice {...task}/>
    <div className="button-row">
      <button className="btn" disabled={task.busy}>{t('site-export.scheduleSave')}</button>
      {task.error === 'SITE_EXPORT_STALE_SETTINGS' && <button className="btn" type="button" onClick={reload}>{t('workspace.retry')}</button>}
    </div>
  </form>;
}

function BackupSize({bytes}:{bytes:number}) {
  const {locale,t} = useText();
  const units = ['bytes','kilobytes','megabytes','gigabytes'] as const;
  const index = Math.min(units.length-1,Math.floor(Math.log(bytes)/Math.log(1024)));
  const size = new Intl.NumberFormat(locale,{maximumFractionDigits:1}).format(bytes/1024**index);
  return <>{t(`site-export.${units[index]!}`,{size})}</>;
}

function BackupRow({backup,download,restore,restoring}:{
  backup:SiteBackup;download:boolean;restore?:(backup:SiteBackup)=>void;restoring:boolean;
}) {
  const {date,errorText,t} = useText();
  const timestamp = date(backup.createdAt);
  return <li className="site-export-backup-row">
    <div>
      <strong><time dateTime={backup.createdAt}>{timestamp}</time></strong>
      <small className="muted">{t(`site-export.source.${backup.source}`)}</small>
    </div>
    <div>{t(`site-export.format.${backup.format}`)}
      {backup.sizeBytes !== null && <small className="muted"><BackupSize bytes={backup.sizeBytes}/></small>}
    </div>
    <div>
      <Badge text={t(`site-export.state.${backup.state}`)} variant={'site-export-status-'+backup.state}/>
      {backup.verifiedAt && <small className="muted">{t('site-export.verified',{date:date(backup.verifiedAt)})}</small>}
      {backup.errorCode && <small className="muted">{errorText(backup.errorCode)}</small>}
    </div>
    {backup.state==='ready' && (download || restore) && <div className="site-export-backup-actions">
      {download && backup.encrypted && <a className="btn" download href={'/api'+backupPath+'/'+backup.id+'/archive'}
        aria-label={t('site-export.archiveDownloadLabel',{date:timestamp})}>
        <Icon name="download"/>{t('site-export.archiveDownload')}
      </a>}
      {download && !backup.encrypted && <small className="muted">{t('site-export.archiveLegacy')}</small>}
      {restore && <button type="button" className="btn" aria-haspopup="dialog"
        aria-label={t('site-export.restoreBackupLabel',{date:timestamp})} disabled={restoring} onClick={()=>restore(backup)}>
        {t('site-export.restoreBackup')}
      </button>}
    </div>}
  </li>;
}

function RestoreBackup({backup,close,accepted}:{backup?:SiteBackup;close:()=>void;accepted:(job:SiteRestore)=>void}) {
  const {date,number,t} = useText();
  const confirmationWord = t('site-export.restoreConfirmationWord');
  const [confirmation,setConfirmation] = useState('');
  const [selected,setSelected] = useState<{file:File;id:string}>();
  const [started,setStarted] = useState(false);
  const [received,setReceived] = useState(0);
  const task = useTask();
  const confirmed = confirmation===confirmationWord && (backup!==undefined || selected!==undefined);
  const input = {confirmation:siteRestoreRequestSchema.shape.confirmation.value};

  async function restoreUpload({file,id}:{file:File;id:string}) {
    if (!file.size) throw new RequestError('SITE_RESTORE_INVALID_ARCHIVE',400);
    const path = restoreUploads+'/'+id;
    setStarted(true);
    if (received!==file.size) {
      const upload = siteRestoreUploadSchema.parse(await send(restoreUploads,'POST',siteRestoreUploadStartSchema,{id,size:file.size}));
      let offset = upload.received;
      setReceived(offset);
      while (offset<file.size) {
        const end = Math.min(file.size,offset+siteRestoreUploadChunkBytes);
        const body = new FormData();
        body.append('file',file.slice(offset,end),'archive.part');
        const next = siteRestoreUploadSchema.parse(await command(path+'?offset='+offset,'PUT',body));
        if (next.received!==end) throw new RequestError('SITE_RESTORE_UPLOAD_STALE',409);
        offset = next.received;
        setReceived(offset);
      }
    }
    return send<SiteRestore>(path+'/finish','POST',siteRestoreRequestSchema,input);
  }

  function cancel() {
    if (task.busy) return;
    if (!selected || !started) { close(); return; }
    void task.run(async ()=>{
      await command(restoreUploads+'/'+selected.id,'DELETE').catch((error:unknown)=>{
        if (!(error instanceof RequestError) || error.status!==404) throw error;
      });
      close();
    });
  }

  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (task.busy || !confirmed) return;
    void task.run(async ()=>{
      const job = backup ? await send<SiteRestore>(backupPath+'/'+backup.id+'/restore','POST',siteRestoreRequestSchema,input)
        : await restoreUpload(selected!);
      accepted(job);
    });
  }
  return <IssueDialog title={t('site-export.restoreSite')} close={cancel}>
    <form className="stack" onSubmit={submit}>
      <p>{backup ? t('site-export.restoreWarning',{date:date(backup.createdAt)}) : t('site-export.restoreUploadWarning')}</p>
      {!backup && <FilePicker label={t('site-export.restoreUploadFile')} hint="site-export.restoreUploadKeys"
        files={selected ? [selected.file] : []} disabled={task.busy || started}
        accept=".gz,.archive,application/octet-stream" testId="site-restore-upload-file"
        onFiles={([file])=>setSelected(file ? {file,id:newId()} : undefined)}/>}
      <Field label={t('site-export.restoreConfirmation')} hintText={t('site-export.restoreConfirmationHelp',{confirmation:confirmationWord})}>
        <input value={confirmation} onChange={event=>setConfirmation(event.target.value)} maxLength={confirmationWord.length}
          autoComplete="off" spellCheck={false} disabled={task.busy} required/>
      </Field>
      {started && selected && <div className="site-export-job">
        <progress value={received} max={selected.file.size} aria-label={t('site-export.restoreUploadProgress')}/>
        <span className="muted">{t('site-export.restoreUploadPercent',{percent:number(Math.floor(received/selected.file.size*100))})}</span>
      </div>}
      <Notice error={task.error}/>
      <div className="button-row">
        <button type="button" className="btn" data-initial-focus disabled={task.busy} onClick={cancel}>{t('issues.cancel')}</button>
        <button className="btn danger" disabled={task.busy || !confirmed}>{t('site-export.restoreSite')}</button>
      </div>
    </form>
  </IssueDialog>;
}

function RestoreProgress({job,error,focus}:{job?:SiteRestore;error?:string;focus:boolean}) {
  const {t} = useText();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(()=>{if (focus) heading.current?.focus();},[focus]);
  return <section className="panel site-export-panel" aria-labelledby="site-export-restore-progress">
    <h2 id="site-export-restore-progress" ref={heading} tabIndex={-1}>{t('site-export.restoreProgress')}</h2>
    <Notice error={job?.errorCode ?? error}/>
    {!job && !error && <Loading/>}
    {job && <div className="site-export-job" role="status">
      <Badge text={t(`site-export.restoreState.${job.state}`)}
        variant={job.state==='completed' ? 'site-export-status-ready' : job.state==='failed' ? 'site-export-status-failed' : ''}/>
      {job.state==='completed' && <span className="muted">{t('site-export.restoreCompletedHelp')}</span>}
    </div>}
  </section>;
}

function Restoration({upload,restoring}:{upload:()=>void;restoring:boolean}) {
  const {t} = useText();
  return <section className="panel site-export-panel" aria-labelledby="site-export-restore">
    <h2 id="site-export-restore">{t('site-export.restore')}</h2>
    <p className="muted">{t('site-export.restoreHelp')}</p>
    <button className="btn" type="button" aria-haspopup="dialog" disabled={restoring} onClick={upload}>
      {t('site-export.restoreUpload')}
    </button>
    <details className="site-export-commands">
      <summary>{t('site-export.commands')}</summary>
      <code>{archiveCommands.backup}</code>
      <code>{archiveCommands.verify}</code>
      <code>{archiveCommands.restore}</code>
      <p>{t('site-export.resumeHelp')}</p>
      <code>{archiveCommands.start}</code>
      <h3>{t('site-export.sandbox')}</h3>
      <p>{t('site-export.sandboxHelp')}</p>
      <p>{t('site-export.sandboxCredentials')}</p>
      <code>{archiveCommands.sandbox}</code>
    </details>
  </section>;
}

export function Backups({manage,download}:{manage:boolean;download:boolean}) {
  const {t} = useText();
  const [search,setSearch] = useSearchParams();
  const [version,setVersion] = useState(0);
  const [restoreSource,setRestoreSource] = useState<SiteBackup|'archive'>();
  const [submittedRestore,setSubmittedRestore] = useState<SiteRestore>();
  const refresh = () => setVersion(value=>value+1);
  const history = usePages<SiteBackup>(backupPath,version,{polling:historyPolling});
  const schedule = useResource<SiteBackupSchedule>(manage ? schedulePath : null);
  const restoreId = siteRestoreSchema.shape.id.safeParse(search.get('restore'));
  const restoreResult = useResource<SiteRestore>(manage && restoreId.success ? siteExportPath+'/restores/'+restoreId.data : null,restorePolling);
  const currentRestore = restoreResult.data ?? (submittedRestore?.id===restoreId.data ? submittedRestore : undefined);
  const restoring = currentRestore?.state==='queued' || currentRestore?.state==='running';
  function accepted(job:SiteRestore) {
    setSubmittedRestore(job);
    setRestoreSource(undefined);
    setSearch(current=>{
      current.set('restore',job.id);
      return current;
    },{replace:true});
  }
  return <>
    <p className="site-export-intro muted">{t('site-export.backupsIntro')}</p>
    <div className="site-export-layout">
      <div className="site-export-controls">
        {manage && <CreateBackup refresh={refresh}/>}
        {manage && <>{schedule.data ? <ScheduleForm key={schedule.data.revision} initial={schedule.data} reload={schedule.refresh}/>
          : schedule.error ? <div className="panel site-export-panel"><Notice error={schedule.error}/>
            <button className="btn" type="button" onClick={schedule.refresh}>{t('workspace.retry')}</button></div> : <Loading/>}</>}
      </div>
      <div className="site-export-results">
        {manage && restoreId.success && <RestoreProgress key={restoreId.data} job={currentRestore}
          error={restoreResult.error} focus={submittedRestore?.id===restoreId.data}/>}
        <section className="panel site-export-history" aria-labelledby="site-export-history">
          <header>
            <h2 id="site-export-history">{t('site-export.history')}</h2>
            <button className="btn" type="button" onClick={refresh} disabled={history.busy}>
              {t('site-export.refresh')}
            </button>
          </header>
          <Notice error={history.error}/>
          {history.loaded ? (history.items.length ? <>
            <ul className="site-export-backup-list">{history.items.map(backup=><BackupRow key={backup.id} backup={backup} download={download}
              restore={manage ? setRestoreSource : undefined} restoring={restoring}/>)}</ul>
            {history.hasMore && <button className="btn more" onClick={history.more} disabled={history.busy}>{t('workspace.more')}</button>}
          </> : <EmptyState icon="archive" title={t('site-export.empty')} hint={t('site-export.emptyHint')}/>)
            : !history.error && <Loading/>}
        </section>
        {manage && <Restoration upload={()=>setRestoreSource('archive')} restoring={restoring}/>}
      </div>
    </div>
    {restoreSource && <RestoreBackup backup={restoreSource==='archive' ? undefined : restoreSource}
      close={()=>setRestoreSource(undefined)} accepted={accepted}/>}
  </>;
}
