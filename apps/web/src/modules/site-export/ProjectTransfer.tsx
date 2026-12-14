import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useOutletContext, useSearchParams } from 'react-router-dom';
import {
  siteProjectArchiveBytes, siteProjectArchiveSchema, siteProjectImportControlSchema, siteProjectImportInputSchema, siteProjectImportJobSchema,
  siteProjectStreamEndSchema, siteProjectStreamImportSchema, siteProjectUploadSchema,
  type Project, type SiteProjectArchive, type SiteProjectImportJob, type SiteProjectImportPreview, type SiteProjectStreamHeader,
  type SiteProjectUserMapping,
} from '@taskcup/shared';
import { get, RequestError, send } from '../../client';
import { useText } from '../../i18n';
import { Badge, Field, Loading, Notice } from '../../ui/components';
import { FilePicker } from '../../ui/FilePicker';
import { useResource, useTask } from '../../ui/hooks';
import { IssueDialog } from '../issues/common';
import { UserSelect } from '../projects/UserSelect';
import { ProjectArchiveExport } from './ProjectArchiveExport';
import { uploadProjectArchive } from './project-upload';

const pollJob = {interval:2_000,until:(job:SiteProjectImportJob|undefined)=>
  job?.state==='completed' || job?.state==='failed',
};

function ImportProgress({path,importId,focus,manage}:{path:string;importId:string;focus:boolean;manage:boolean}) {
  const {t,number} = useText();
  const endpoint = path+'/imports/'+importId;
  const {data:job,error,refresh} = useResource<SiteProjectImportJob>(endpoint,pollJob);
  const heading = useRef<HTMLHeadingElement>(null);
  const task = useTask();
  const [confirmCancel,setConfirmCancel] = useState(false);
  useEffect(()=>{if (focus) heading.current?.focus();},[focus]);
  function control(action:'retry'|'cancel') {
    void task.run(async ()=>{
      await send(endpoint+'/'+action,'POST',siteProjectImportControlSchema,{});
      setConfirmCancel(false);
      refresh();
      heading.current?.focus();
    });
  }
  const failed = manage && job?.state==='failed' && job.errorCode!=='SITE_PROJECT_IMPORT_CANCELLED';
  return <section className="panel site-export-panel" aria-labelledby="project-import-progress">
    <h3 id="project-import-progress" ref={heading} tabIndex={-1}>{t('site-export.importProgress')}</h3>
    <Notice error={error ?? job?.errorCode ?? undefined}/>
    {!job && !error && <Loading/>}
    {job && <div className="site-export-job" role="status">
      <Badge text={t(`site-export.importState.${job.state}`)}
        variant={job.state==='completed' ? 'site-export-status-ready' : job.state==='failed' ? 'site-export-status-failed' : ''}/>
      {job.total>0 && <>
        <progress value={job.processed} max={job.total} aria-labelledby="project-import-progress"/>
        <span className="muted">{t('site-export.importCount',{count:number(job.processed),total:number(job.total)})}</span>
      </>}
    </div>}
    {failed && <div className="button-row">
      <button className="btn" type="button" disabled={task.busy} onClick={()=>control('retry')}>{t('site-export.importRetry')}</button>
      <button className="btn" type="button" disabled={task.busy} onClick={()=>{task.clear();setConfirmCancel(true);}}>
        {t('site-export.importCancel')}
      </button>
    </div>}
    {!confirmCancel && <Notice error={task.error}/>}
    {confirmCancel && <IssueDialog title={t('site-export.importCancel')} close={()=>{if (!task.busy) setConfirmCancel(false);}}>
      <p>{t('site-export.importCancelHelp')}</p>
      <Notice error={task.error}/>
      <div className="button-row">
        <button type="button" className="btn" data-initial-focus disabled={task.busy} onClick={()=>setConfirmCancel(false)}>
          {t('workspace.cancel')}
        </button>
        <button type="button" className="btn danger" disabled={task.busy} onClick={()=>control('cancel')}>{t('site-export.importCancel')}</button>
      </div>
    </IssueDialog>}
  </section>;
}

const knownOmissions = [
  'LEGACY_ISSUE_FIELDS_ONLY','UNMATCHED_GROUP','UNMATCHED_VERSION','UNMATCHED_OPTION','UNMATCHED_PROJECT',
  'UNMATCHED_EXTERNAL_ISSUE','UNMATCHED_LINK_TYPE','UNMATCHED_RESOLUTION','UNMATCHED_PRINCIPAL',
] as const;
const omissionCodes = new Set<string>(knownOmissions);
function isKnownOmission(code:string):code is typeof knownOmissions[number] {
  return omissionCodes.has(code);
}

function ImportPreview({source,preview}:{source:SiteProjectArchive['source'];preview:SiteProjectImportPreview}) {
  const {t,number} = useText();
  const omissions = preview.omissions ?? [];
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(()=>heading.current?.focus(),[]);
  return <section className="site-export-import-preview" aria-labelledby="site-export-import-preview">
    <h4 id="site-export-import-preview" ref={heading} tabIndex={-1}>{t('site-export.previewImport')}</h4>
    <dl>
      <div><dt>{t('site-export.archiveSource')}</dt><dd>{t('site-export.archiveSourceValue',source)}</dd></div>
      <div><dt>{t('site-export.archiveContents')}</dt><dd>{t(`site-export.mode.${preview.mode}`)}</dd></div>
      {preview.mode==='project' && <div>
        <dt>{t('site-export.importIssueCount')}</dt><dd>{number(preview.issueCount)}</dd>
      </div>}
    </dl>
    <div role="status">
      {!!preview.conflicts.length && <p className="notice error">{t('site-export.importConflicts')}</p>}
      {!preview.conflicts.length && !omissions.length && <p className="notice success">{t('site-export.importReady')}</p>}
      {!!preview.conflicts.length && <ul>{preview.conflicts.map(({code,reference})=><li key={code+'|'+(reference??'')}>
        {t(`site-export.conflict.${code}`)}{reference && <small className="muted">{reference}</small>}
      </li>)}</ul>}
      {!!omissions.length && <>
        <p>{t('site-export.importOmissions')}</p>
        <ul>{omissions.map(({code,reference,count})=><li key={code+'|'+(reference??'')}>
          {t(`site-export.omission.${isKnownOmission(code) ? code : 'OTHER'}`,{count:number(count)})}
          {reference && <small className="muted">{reference}</small>}
        </li>)}</ul>
      </>}
    </div>
  </section>;
}

type PersonMatch = NonNullable<SiteProjectImportPreview['people']>[number];

function PersonMapping({person,mapping,candidates,change,disabled}:{
  person:PersonMatch;mapping?:SiteProjectUserMapping;candidates:string;disabled:boolean;
  change:(sourceId:string,mapping?:SiteProjectUserMapping)=>void;
}) {
  const {t} = useText();
  const {name,sourceId,suggestedUserId} = person;
  return <fieldset className="site-export-person" disabled={disabled}>
    <legend>{name}</legend>
    <Field label={t('site-export.mappingChoice')}>
      <select value={mapping?.choice ?? ''} onChange={event=>{
        const choice = event.currentTarget.value;
        if (choice==='existing') change(sourceId,{sourceId,choice,userId:''});
        else if (choice==='inactive' || choice==='former') change(sourceId,{sourceId,choice});
        else change(sourceId);
      }}>
        <option value="">{t(suggestedUserId ? 'site-export.mappingMatched' : 'site-export.mappingFormer')}</option>
        <option value="existing">{t('site-export.mappingExisting')}</option>
        <option value="inactive">{t('site-export.mappingInactive')}</option>
        {suggestedUserId && <option value="former">{t('site-export.mappingFormer')}</option>}
      </select>
    </Field>
    {mapping?.choice==='existing' && <UserSelect path={candidates} name={'mapping-'+sourceId}
      label={t('site-export.mappingAccount')} value={mapping.userId} optional={t('projects.chooseUser')}
      onChange={userId=>change(sourceId,{sourceId,choice:'existing',userId})}/>}
  </fieldset>;
}

function ImportPeople({people,candidates,mappings,change,disabled}:{
  people:PersonMatch[];candidates:string;mappings:Record<string,SiteProjectUserMapping>;disabled:boolean;
  change:(sourceId:string,mapping?:SiteProjectUserMapping)=>void;
}) {
  const {t,number} = useText();
  const [limit,setLimit] = useState(20);
  return <details className="site-export-import-preview site-export-people">
    <summary>{t('site-export.mappingTitle',{count:number(people.length)})}</summary>
    <p className="muted">{t('site-export.mappingHelp')}</p>
    {people.slice(0,limit).map(person=><PersonMapping key={person.sourceId} person={person} candidates={candidates}
      mapping={mappings[person.sourceId]} change={change} disabled={disabled}/>)}
    {limit<people.length && <button className="btn" type="button" onClick={()=>setLimit(limit+20)}>{t('projects.moreUsers')}</button>}
  </details>;
}

type UploadCheckpoint = {revision:string;upload:ReturnType<typeof siteProjectUploadSchema.parse>};
type StreamInput = {uploadPath:string;end:ReturnType<typeof siteProjectStreamEndSchema.parse>};
type PendingImport = {preview:SiteProjectImportPreview} & (
  {archive:SiteProjectArchive} | ({archive:SiteProjectStreamHeader} & StreamInput)
);

function isStream(file:File) {
  return /\.(jsonl|ndjson)$/i.test(file.name) || file.type==='application/x-ndjson';
}

async function readLegacyArchive(file:File) {
  if (file.size > siteProjectArchiveBytes-1024)
    throw new RequestError('SITE_PROJECT_ARCHIVE_TOO_LARGE',413);
  try {
    const data:unknown = JSON.parse(await file.text());
    return siteProjectArchiveSchema.parse(data);
  } catch {
    throw new RequestError('SITE_EXPORT_INVALID_ARCHIVE',400);
  }
}

function ImportProject({path,candidates,accepted}:{path:string;candidates:string;accepted:(job:SiteProjectImportJob)=>void}) {
  const {t,number} = useText();
  const [file,setFile] = useState<File>();
  const [checked,setChecked] = useState<PendingImport>();
  const [checkpoint,setCheckpoint] = useState<UploadCheckpoint>();
  const [mappings,setMappings] = useState<Record<string,SiteProjectUserMapping>>({});
  const task = useTask();
  const userMappings = Object.values(mappings);
  const missingAccount = userMappings.some(mapping=>mapping.choice==='existing' && !mapping.userId);

  function changeMapping(sourceId:string,mapping?:SiteProjectUserMapping) {
    setMappings(current=>{
      const next = {...current};
      if (mapping) next[sourceId]=mapping;
      else delete next[sourceId];
      return next;
    });
    task.clear();
  }

  function inspect(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file || task.busy) return;
    setChecked(undefined);
    setMappings({});
    void task.run(async ()=>{
      const {revision} = await get<{revision:string}>(path+'/configuration-state');
      if (isStream(file)) {
        try {
          const prior = checkpoint?.revision===revision ? checkpoint.upload : undefined;
          const {header,uploadPath,end} = await uploadProjectArchive(path,file,revision,prior,upload=>setCheckpoint({revision,upload}));
          const preview = await send<SiteProjectImportPreview>(uploadPath+'/preview','POST',siteProjectStreamEndSchema,end);
          setChecked({archive:header,uploadPath,end,preview});
        } catch (error) {
          if (error instanceof RequestError && error.status===404) setCheckpoint(undefined);
          throw error;
        }
      } else {
        const archive = await readLegacyArchive(file);
        const preview = await send<SiteProjectImportPreview>(path+'/preview','POST',siteProjectImportInputSchema,{revision,archive});
        setChecked({archive,preview});
      }
    });
  }

  function apply() {
    if (!checked || checked.preview.conflicts.length || task.busy || missingAccount) return;
    void task.run(async ()=>{
      const job = 'uploadPath' in checked
        ? await send<SiteProjectImportJob>(checked.uploadPath+'/import','POST',siteProjectStreamImportSchema,{...checked.end,userMappings})
        : await send<SiteProjectImportJob>(path+'/import','POST',siteProjectImportInputSchema,{revision:checked.preview.revision,archive:checked.archive});
      setFile(undefined);
      setChecked(undefined);
      setCheckpoint(undefined);
      setMappings({});
      accepted(job);
    });
  }

  return <form className="panel site-export-panel" onSubmit={inspect} aria-labelledby="project-import">
    <h3 id="project-import">{t('site-export.projectImport')}</h3>
    <p className="muted">{t('site-export.projectImportHelp')}</p>
    <FilePicker label={t('site-export.projectFile')} hint="site-export.projectFileHelp"
      testId="site-export-project-file" accept=".json,.jsonl,.ndjson,application/json,application/x-ndjson" files={file ? [file] : []} disabled={task.busy}
      onFiles={files=>{
        setFile(files[0]);
        setChecked(undefined);
        setCheckpoint(undefined);
        setMappings({});
        task.clear();
      }}/>
    {file && isStream(file) && task.busy && !checked && <div className="site-export-job" role="status">
      <progress aria-label={t('site-export.uploading')}/>
      <span className="muted">{t('site-export.uploadProgress',{count:number(checkpoint?.upload.records ?? 0)})}</span>
    </div>}
    {checked && <ImportPreview source={checked.archive.source} preview={checked.preview}/>}
    {!!checked?.preview.people?.length && <ImportPeople people={checked.preview.people} candidates={candidates}
      mappings={mappings} change={changeMapping} disabled={task.busy}/>}
    <Notice error={task.error}/>
    <div className="button-row">
      <button className="btn" disabled={!file || task.busy}>{t(checkpoint && task.error==='NETWORK' && !checked
        ? 'site-export.resumeUpload' : 'site-export.inspectFile')}</button>
      {checked && !checked.preview.conflicts.length && <button className="btn primary" type="button"
        disabled={task.busy || missingAccount || !!task.error && task.error!=='NETWORK'} onClick={apply}>{t('site-export.applyImport')}</button>}
    </div>
  </form>;
}

export function ProjectTransfer() {
  const {t} = useText();
  const {project,base} = useOutletContext<{project:Project;base:string}>();
  const [search,setSearch] = useSearchParams();
  const [submittedImport,setSubmittedImport] = useState<string>();
  const importId = siteProjectImportJobSchema.shape.id.safeParse(search.get('import'));
  const manage = !project.archived && project.actions.includes('site-export.project.manage');
  const path = base+'/site-export';
  return <section className="site-export-page" aria-labelledby="project-transfer-heading">
    <h2 id="project-transfer-heading">{t('site-export.projectTitle')}</h2>
    <p className="site-export-intro muted">{t('site-export.projectIntro')}</p>
    <div className="site-export-layout">
      <ProjectArchiveExport key={path} path={path}/>
      <div className="site-export-results">
        {manage && <ImportProject key={project.id} path={path} candidates={base+'/candidates'} accepted={job=>{
          setSubmittedImport(job.id);
          setSearch({import:job.id},{replace:true});
        }}/>}
        {importId.success && <ImportProgress key={importId.data} path={path} importId={importId.data} manage={manage}
          focus={submittedImport===importId.data}/>}
      </div>
    </div>
  </section>;
}
