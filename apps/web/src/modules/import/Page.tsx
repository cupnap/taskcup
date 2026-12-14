import {useEffect, useId, useRef, useState} from 'react';
import {useOutletContext} from 'react-router-dom';
import {
  importMappingSchema, importProjectFields, importSystemFields,
  type ImportMapping, type ImportSourceMatches, type Project,
} from '@taskcup/shared';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Loading, Notice} from '../../ui/components';
import {useTask} from '../../ui/hooks';
import {importCommands} from './commands';
import {FileSource} from './FileSource';
import {MappingSection} from './MappingSection';
import {NormalizedMapping, normalizedReportColumns} from './NormalizedMapping';
import {useFocusTargets, useImportSettings, useMappingDraft, useReadyJob, useTrackedJob} from './page-state';
import {ImportProgress, RunImportDialog, importJobFinished} from './Progress';
import {ImportReport} from './Report';
import {RemoteImportSource, type RemoteSelection} from './RemoteSource';
import {SavedMappings} from './SavedMappings';
import {ImportSettingsPanel} from './Settings';

export function ProjectImportPage() {
  const {project,base} = useOutletContext<{project:Project; base:string}>();
  const canSave = project.actions.includes('import.project');
  return <ImportPage key={project.id} path={`${base}/imports`} system={false} canSave={canSave}
    canUpload={canSave && !project.archived && project.actions.includes('issue.create')} />;
}

export function SystemImportPage() {
  const {user} = useSession();
  if (!user?.actions?.includes('import.system')) return <Notice error="FORBIDDEN" />;
  return <ImportPage key={user.id} path="/imports" system canSave canUpload mayCreateUsers={user.actions.includes('admin.users.manage')} />;
}

function ImportPage({path,system,canSave,canUpload,mayCreateUsers = false}: {
  path: string; system: boolean; canSave: boolean; canUpload: boolean; mayCreateUsers?: boolean;
}) {
  const {t} = useText();
  const task = useTask();
  const runTask = useTask();
  const {remote,setRemote,source,setSource,jobPath,jobResource,job,setSnapshot,track} = useTrackedJob(path,system);
  const draft = useMappingDraft();
  const {refs,focus} = useFocusTargets();
  const {format,delimiter} = source;
  const [file,setFile] = useState<File>();
  const [normalizedAssignments,setNormalizedAssignments] = useState<ImportMapping['columns']>();
  const [appliedNormalized,setAppliedNormalized] = useState<ImportMapping['columns']>();
  const [remoteSelection,setRemoteSelection] = useState<RemoteSelection>();
  const [confirmRun,setConfirmRun] = useState(false);
  const [matchChoice,setMatchChoice] = useState<{jobId:string;action:ImportSourceMatches}>();
  const error = useRef<HTMLDivElement>(null);
  const heading = useId();
  const mappingId = useId();
  const savedId = useId();
  const fields = system ? importSystemFields : importProjectFields;
  const isCsv = !remote && format === 'csv';
  const {resource:settingsResource,settings,setSaved:setSavedSettings,canCreateUsers,canGrantProjectRoles} =
    useImportSettings(system,mayCreateUsers);
  const report = job?.report?.valid === null ? undefined : job?.report;
  const matchAction = matchChoice && matchChoice.jobId === job?.id ? matchChoice.action : 'create';
  const checking = !!jobPath && (!jobResource.error || !!job) && !importJobFinished(job);
  const busy = task.busy || runTask.busy || checking;
  const sourceLocked = busy || !canUpload;
  const canRun = job?.state === 'ready' && !!report &&
    ((report.valid ?? 0) > 0 || report.entities.projects > 0 || report.entities.users > 0);
  const checked = importMappingSchema.safeParse({version:1,delimiter,columns:draft.assignments});
  const mapping = checked.success ? checked.data : undefined;
  const columns = draft.inspected?.map((header,index) => ({index,header})) ?? draft.assignments;
  const normalizedColumns = job?.state === 'ready' && report && (remote ? remoteSelection : file && !isCsv && format !== 'json')
    ? normalizedReportColumns(report,fields) : [];
  const Title = system ? 'h1' : 'h2';
  const Heading = system ? 'h2' : 'h3';

  useEffect(() => {
    if (task.error) error.current?.focus();
  },[task.error]);
  useReadyJob(job,draft,focus);

  function changed() {
    if (jobPath) track();
    task.clear();
  }

  const {apply,runPreview,runRemotePreview,runImport,cancelImport,save} = importCommands({path,task,runTask,source,setSource,jobPath,
    jobResource,setSnapshot,track,draft,focus,fields,isCsv,mapping,matchAction,setRemoteSelection,setNormalizedAssignments,
    setAppliedNormalized,setConfirmRun,createUsers:canCreateUsers && source.createUsers,
    grantProjectRoles:canGrantProjectRoles && format === 'json' && source.grantProjectRoles});

  return <section className="import-page" aria-labelledby={heading}>
    <header className="import-heading">
      <Title id={heading}>{t('import.title')}</Title>
      <p className="muted">{t(system ? 'import.systemIntro' : 'import.projectIntro')}</p>
    </header>
    {system && <ImportSettingsPanel fetchedVersion={settingsResource.data?.version} settings={settings} error={settingsResource.error}
      onSaved={setSavedSettings} reload={settingsResource.refresh} />}
    <div className="import-workspace">
      <div className="import-main">
        <section className="panel import-card">
          <Heading>{t('import.source')}</Heading>
          {!canUpload && <p className="muted">{t('import.projectReadOnly')}</p>}
          <ImportMethod remote={remote} disabled={sourceLocked} onChange={value => {
            setRemote(value);
            setRemoteSelection(undefined);
            changed();
          }} />
          {remote ? <RemoteImportSource path={path} system={system} disabled={sourceLocked} onPreview={runRemotePreview}
            onSelectionChange={() => {
              setRemoteSelection(undefined);
              setNormalizedAssignments(undefined);
              changed();
            }}
            onDisconnect={() => {
              setRemoteSelection(undefined);
              setNormalizedAssignments(undefined);
            }} /> : <FileSource source={source} file={file} system={system} settings={settings} canCreateUsers={canCreateUsers}
            canGrantProjectRoles={canGrantProjectRoles} disabled={sourceLocked} validate={file => runPreview(file,isCsv)}
            change={options => {
              if (format !== options.format) setFile(undefined);
              if (format !== options.format || delimiter !== options.delimiter || source.encoding !== options.encoding)
                draft.clearInspection();
              setSource(options);
              changed();
            }}
            choose={next => {
              setFile(next);
              draft.clearInspection();
              changed();
            }} />}
          {task.busy && !job && <Loading />}
        </section>
        {(task.error || task.success) && <div ref={error} tabIndex={-1}><Notice error={task.error} success={task.success} /></div>}
        {isCsv && !!columns.length && <MappingSection id={mappingId} Heading={Heading} headingRef={refs.mapping} system={system}
          columns={columns} assignments={draft.assignments} fields={fields} sourceValues={draft.sourceValues} mapping={mapping}
          name={draft.name} selected={draft.selected} canSave={canSave} canValidate={!!file && !!mapping && !sourceLocked} busy={busy}
          change={value => {
            draft.setAssignments(value);
            changed();
          }} rename={draft.setName} copy={draft.forget} save={save} validate={() => {
            if (file && mapping) runPreview(file,false);
          }} />}
        {jobResource.error && <div className="stack">
          <Notice error={jobResource.error} />
          <div className="button-row"><button className="btn" type="button" onClick={jobResource.refresh}>{t('import.refresh')}</button></div>
        </div>}
        {checking && !job && <Loading />}
        {report && job?.mode === 'preview' && <ImportReport report={report} downloadPath={`${path}/jobs/${job.id}/report`}
          headingRef={refs.results} Heading={Heading} sourceWarnings={job.sourceWarnings} sourcePlan={job.sourcePlan}
          matchAction={matchAction} chooseMatchAction={action => setMatchChoice({jobId:job.id,action})} matchDisabled={sourceLocked}>
          {!!normalizedColumns.length && <NormalizedMapping columns={normalizedColumns} fields={fields} sourceValues={job.sourceValues}
            assignments={normalizedAssignments ?? appliedNormalized ?? normalizedColumns} edited={!!normalizedAssignments} busy={busy}
            change={setNormalizedAssignments} revalidate={normalized => {
              if (remoteSelection) runRemotePreview(remoteSelection,normalized);
              else if (file) runPreview(file,false,normalized);
            }} />}
          {job.state === 'ready' && <div className="button-row">
            {canRun && <button className="btn primary" type="button"
              disabled={sourceLocked || !!jobResource.error || !!normalizedAssignments} onClick={() => {
              runTask.clear();
              setConfirmRun(true);
            }}>{t('import.start')}</button>}
            <button className="btn" type="button" disabled={sourceLocked || !!jobResource.error}
              onClick={cancelImport}>{t('import.cancel')}</button>
          </div>}
        </ImportReport>}
        {!!job && job.state !== 'ready' && <ImportProgress job={job} Heading={Heading} headingRef={refs.progress}
          disabled={!canUpload || task.busy || runTask.busy || !!jobResource.error} onCancel={cancelImport} />}
        {report && job?.mode === 'import' && <ImportReport report={report} downloadPath={`${path}/jobs/${job.id}/report`}
          headingRef={refs.results} Heading={Heading} importing />}
      </div>
      <SavedMappings path={path} id={savedId} visible={isCsv} Heading={Heading} headingRef={refs.saved} canSave={canSave} busy={busy}
        version={draft.listVersion} apply={load => {
          void task.run(async () => {
            const {mapping,saved} = await load();
            apply(mapping,saved);
          },'import.mappingApplied');
        }} deleted={saved => {
          if (draft.selected?.id === saved.id) draft.forget();
          draft.listChanged();
          focus('saved');
          void task.run(async () => {},'import.mappingDeleted');
        }} />
    </div>
    {confirmRun && job && <RunImportDialog job={job} busy={runTask.busy} error={runTask.error}
      onRun={runImport} close={() => setConfirmRun(false)} />}
  </section>;
}

function ImportMethod({remote, disabled, onChange}: {
  remote: boolean; disabled: boolean; onChange: (remote: boolean) => void;
}) {
  const {t} = useText();
  const group = useId();
  return <fieldset className="import-method" disabled={disabled}>
    <legend>{t('import.method')}</legend>
    <label className="import-checkbox">
      <input type="radio" name={group} checked={!remote} onChange={() => onChange(false)} />
      {t('import.fileMethod')}
    </label>
    <label className="import-checkbox">
      <input type="radio" name={group} checked={remote} onChange={() => onChange(true)} />
      {t('import.apiMethod')}
    </label>
  </fieldset>;
}
