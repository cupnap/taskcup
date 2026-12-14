import {useEffect, useRef, useState} from 'react';
import {Link, useNavigate, useOutletContext, useSearchParams} from 'react-router-dom';
import {idSchema, issueHierarchyLevel, issueOpsBulkArchiveSchema, issueOpsBulkCreateSchema, type Issue, type IssueCreation, type IssueOpsArchiveJob, type IssueSearchResult, type Project} from '@taskcup/shared';
import {RequestError, send} from '../../client';
import {useText} from '../../i18n';
import {useProjectEvents} from '../../realtime';
import {Field, Input, Loading, Notice} from '../../ui/components';
import {usePages, useResource, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {issueFormText, projectPath, useDelayed, useIssueOptions} from '../issues/api';
import {IssuePicker, IssueReference, More} from '../issues/common';
import {cancelArchiveJob, operationsPath, purgeIssue, restoreIssue, statePage, type StoredIssue} from './api';
import {ConfirmIssueOperation, IssueOperationForm} from './Dialogs';

const jobActive = (job?: IssueOpsArchiveJob) => job?.state === 'queued' || job?.state === 'running';
const jobPolling = {
  interval:600,
  until:(job: IssueOpsArchiveJob | undefined) => !!job && !jobActive(job),
};
const jobMessages = {
  queued:'issue-ops.jobQueued', running:'issue-ops.jobRunning', completed:'issue-ops.jobCompleted',
  failed:'issue-ops.jobFailed', cancelled:'issue-ops.jobCancelled',
} as const;

export function BulkArchiveDialog({project, query, selected = [], close}: {
  project: Project; query: string; selected?: string[]; close: () => void;
}) {
  const {t} = useText();
  const nav = useNavigate();
  const [mode, setMode] = useState(selected.length ? 'keys' : 'tql');
  return <IssueOperationForm title={t('issue-ops.bulkArchive')} close={close} save={async form => {
    const request = mode === 'keys'
      ? {keys:issueFormText(form,'keys').split(/[\s,]+/u).filter(Boolean)}
      : {tql:issueFormText(form,'tql')};
    const job = await send<IssueOpsArchiveJob>(operationsPath(project.id) + '/archive/bulk','POST',issueOpsBulkArchiveSchema,request);
    void nav(statePage(project.id,'archive') + '?' + new URLSearchParams({job:job.id}));
  }}>
    <p className="muted">{t('issue-ops.bulkArchiveDetails')}</p>
    <Field label={t('issue-ops.selectionMode')}>
      <select value={mode} data-initial-focus onChange={event => setMode(event.target.value)}>
        <option value="tql">{t('issue-ops.byQuery')}</option>
        <option value="keys">{t('issue-ops.byKeys')}</option>
      </select>
    </Field>
    {mode === 'tql'
      ? <Field label={t('issue-ops.archiveTql')}><textarea dir="ltr" name="tql" rows={4} required maxLength={16000} defaultValue={query}/></Field>
      : <Field label={t('issue-ops.archiveKeys')} hint="issue-ops.archiveKeysHint">
        <textarea dir="ltr" name="keys" rows={4} required maxLength={22000} defaultValue={selected.join('\n')}/>
      </Field>}
  </IssueOperationForm>;
}

export function BulkCreateDialog({project, close, created}: {
  project: Project; close: () => void; created: (items: Issue[]) => void;
}) {
  const {t, number} = useText();
  const options = useIssueOptions(project.id);
  const [typeId, setTypeId] = useState('');
  const [parent, setParent] = useState<IssueSearchResult | null>(null);
  const [text, setText] = useState('');
  const available = options.data?.types ?? [];
  const type = available.find(type => type.id === typeId) ?? available.find(type => type.isDefault) ?? available[0];
  const titles = text.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  const valid = titles.length > 0 && titles.length <= 50 && titles.every(title => title.length <= 255)
    && !!type && (!type.subtask || !!parent);
  return <IssueOperationForm title={t('issue-ops.createMany')} close={close} disabled={!valid} save={async () => {
    const result = await send<{items: IssueCreation[]}>(operationsPath(project.id) + '/bulk-create','POST',issueOpsBulkCreateSchema,
      {titles,typeId:type?.id,parentId:parent?.id});
    created(result.items.filter((item): item is Issue => 'id' in item));
  }}>
    <Field label={t('issue-ops.createManyTitles')} hint="issue-ops.createManyHint">
      <textarea rows={7} value={text} required data-initial-focus maxLength={16000}
        onChange={event => setText(event.target.value)}/>
    </Field>
    <p className="muted" aria-live="polite">{t('issue-ops.createManyCount',{count:number(titles.length)})}</p>
    {(titles.length > 50 || titles.some(item => item.length > 255)) && <p className="notice error" role="alert">{t('issue-ops.createManyLimit')}</p>}
    {type && <Field label={t('issues.field.type')}><select value={type.id} onChange={event => {
      setTypeId(event.target.value); setParent(null);
    }}>
      {available.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
    </select></Field>}
    {type && issueHierarchyLevel(type) < (options.data?.topHierarchyLevel ?? 1) && <IssuePicker key={type.id}
      label={t('issues.field.parent')} value={parent} onChange={setParent}
      projectId={type.subtask ? project.id : undefined} hierarchyLevel={issueHierarchyLevel(type) + 1}/>}
    {!options.error && !options.data && <Loading/>}
    <Notice error={options.error}/>
  </IssueOperationForm>;
}

export function IssueStatePage({state}: {state: 'archive' | 'trash'}) {
  const {t, date, number} = useText();
  const {project} = useOutletContext<{project: Project}>();
  const [params] = useSearchParams();
  const parsed = idSchema.safeParse(params.get('job'));
  const jobId = parsed.success ? parsed.data : undefined;
  const [query, setQuery] = useState('');
  const [revision, setRevision] = useState(0);
  const [picks, setPicks] = useState(new Set<string>());
  const [restore, setRestore] = useState<string[]>();
  const [bulk, setBulk] = useState(false);
  const [purge, setPurge] = useState<string>();
  const archived = state === 'archive';
  const canRestore = project.actions.includes(archived ? 'issue-ops.restore' : 'issue.delete') && !project.archived;
  const canPurge = !archived && project.actions.includes('issue-ops.trash.purge') && !project.archived;
  const canArchive = project.actions.includes('issue-ops.archive') && !project.archived;
  const delayed = useDelayed(query.trim());
  const path = operationsPath(project.id);
  const list = usePages<StoredIssue>(path + '/' + state + '?' + new URLSearchParams({q:delayed}),revision);
  const jobPath = archived && canArchive && jobId ? path + '/archive/jobs/' + encodeURIComponent(jobId) : null;
  const status = useResource<IssueOpsArchiveJob>(jobPath,jobPolling);
  const cancellation = useTask();
  const progressRegion = useRef<HTMLDivElement>(null);
  const [restored,setRestored] = useState(false);
  const title = t(archived ? 'issue-ops.archiveTitle' : 'issue-ops.trash');
  const selected = list.items.filter(({key}) => picks.has(key)).map(({key}) => key);
  const reload = () => setRevision(value => value + 1);
  useProjectEvents(project.id,event => {
    if (event.type === 'issue.deleted' || event.type === 'issue-ops.archived' || event.type === 'issue-ops.restored') reload();
  },reload);
  useEffect(() => {
    if (status.data?.state && !jobActive(status.data)) setRevision(value => value + 1);
  },[status.data?.state]);
  function select(key: string, value: boolean) {
    setPicks(current => {
      const next = new Set(current);
      if (value) next.add(key);
      else next.delete(key);
      return next;
    });
  }
  function chooseRestore(keys: string[]) {
    setRestored(false);
    setRestore(keys);
  }
  const job = status.data;
  return <section className="panel ops-state stack">
    <header className="ops-state-header">
      <div>
        <Link to={projectPath(project.id) + '/issues'} className="ops-back-link">{t('issues.backToList')}</Link>
        <h2>{title}</h2>
      </div>
      <div className="issue-actions">
        {archived && !project.archived && <a className="btn" download href={'/api' + path + '/archive/export?' + new URLSearchParams({q:delayed})}>
          {t('issue-ops.exportArchive')}
        </a>}
        {archived && canArchive && <button className="btn" type="button" onClick={() => setBulk(true)}>
          <Icon name="archive"/>{t('issue-ops.bulkArchive')}
        </button>}
        {canRestore && selected.length > 0 &&
          <button className="btn primary" type="button" onClick={() => chooseRestore(selected)}>
            {t('issue-ops.restoreSelected',{count:number(selected.length)})}
          </button>}
      </div>
    </header>
    {job && <div className="ops-job">
      <div ref={progressRegion} role="status" tabIndex={-1}>
        <strong>{t(jobMessages[job.state])}</strong>
        <p>{t('issue-ops.jobProgress',{count:number(job.processed) + '/' + number(job.total)})}</p>
        {job.skipped > 0 && <p>{t('issue-ops.jobSkipped',{count:number(job.skipped)})}</p>}
        {jobActive(job) && job.total > 0 &&
          <progress value={job.processed} max={job.total} aria-label={t('issue-ops.jobRunning')}/>}
      </div>
      {jobPath && jobActive(job) && <div className="issue-actions">
        <button className="btn" type="button" disabled={cancellation.busy} onClick={() => {
          void cancellation.run(async () => {
            await cancelArchiveJob(jobPath);
            progressRegion.current?.focus();
            status.refresh();
          });
        }}>{t('issue-ops.cancelArchiveJob')}</button>
      </div>}
      <Notice error={cancellation.error}/>
    </div>}
    <Notice error={status.error ?? list.error} success={restored ? 'issue-ops.restored' : undefined}/>
    <div className="ops-archive-search">
      <Input type="search" label={t('issue-ops.searchArchive')} value={query} maxLength={254} onChange={event => {
        setQuery(event.target.value); setPicks(new Set());
      }}/>
    </div>
    {!list.loaded && !list.error && <Loading/>}
    {list.loaded && !list.items.length && <div className="ops-empty">
      <Icon name="archive"/>
      <span>{t(delayed ? 'issues.noMatches' : archived ? 'issue-ops.archiveEmpty' : 'issue-ops.trashEmpty')}</span>
    </div>}
    {!!list.items.length && <ul className="ops-state-list">
      {list.items.map(item => <li key={item.id}>
        {canRestore && <input type="checkbox" checked={picks.has(item.key)}
          aria-label={t('issue-ops.selectIssue',{key:item.key})} onChange={event => select(item.key,event.target.checked)}/>}
        <div className="ops-state-item">
          {archived ? <IssueReference issue={item}/> : <div className="issue-reference"><code>{item.key}</code><span>{item.title}</span></div>}
          <span className="ops-state-date">{t(archived ? 'issue-ops.archiveSince' : 'issue-ops.trashSince')} <time dateTime={item.since}>{date(item.since)}</time></span>
        </div>
        {(canRestore || canPurge) && <div className="issue-actions ops-state-row-actions">
          {canRestore && <button className="btn issue-small-button" type="button"
            aria-label={t('issue-ops.restoreIssue',{key:item.key})} onClick={() => chooseRestore([item.key])}>{t('issue-ops.restore')}</button>}
          {canPurge && <button className="btn issue-small-button issue-danger" type="button"
            aria-label={t('issue-ops.purgeIssue',{key:item.key})} onClick={() => setPurge(item.key)}>{t('issue-ops.purge')}</button>}
        </div>}
      </li>)}
    </ul>}
    {list.hasMore && <More busy={list.busy} more={list.more}/>}
    {bulk && <BulkArchiveDialog project={project} query={'project = ' + project.key} close={() => setBulk(false)}/>}
    {purge && <ConfirmIssueOperation danger title={t('issue-ops.purge')} prompt={t('issue-ops.purgeIssue',{key:purge})}
      detail={t('issue-ops.purgeDetails')} close={() => setPurge(undefined)} save={async () => {
        await purgeIssue(purge);
        select(purge,false);
        reload();
      }}/>}
    {restore && <IssueOperationForm title={t('issue-ops.restore')} close={() => setRestore(undefined)} save={async () => {
      try {
        for (const key of restore) {
          try {
            await restoreIssue(key,state);
          } catch (error) {
            if (restore.length === 1 || !(error instanceof RequestError) || error.status !== 404) throw error;
          }
          select(key,false);
        }
        setRestored(true);
      } finally {
        reload();
      }
    }}>
      <p className="ops-prompt">{t('issue-ops.restoreSelectionPrompt', {key: restore[0]!, count: restore.length})}</p>
      <p className="muted">{t('issue-ops.restoreDetails')}</p>
    </IssueOperationForm>}
  </section>;
}
