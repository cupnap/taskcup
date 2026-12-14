import {useId,useRef,useState} from 'react';
import {Link} from 'react-router-dom';
import type {DirectorySyncRun,DirectorySyncSource,Page} from '@taskcup/shared';
import {command} from '../../client';
import {useText} from '../../i18n';
import {Badge,EmptyState,Loading,Notice} from '../../ui/components';
import {usePages,useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {SourceForm,sourcePath} from './SourceForm';
import {LdapWrite} from './LdapWrite';
import {Conflicts} from './Conflicts';

const scimPath = '/api/scim/v2';
const runPolling = {
  interval:2000,
  until:(page:Page<DirectorySyncRun>|undefined)=>!!page && !page.items.some(run=>run.status==='queued' || run.status==='running'),
};
type Editor = {source?:DirectorySyncSource};
type RunHistory = {source:DirectorySyncSource;version:number};

export function Sources() {
  const {t,number} = useText();
  const [version,refresh] = useState(0);
  const [editing,setEditing] = useState<Editor>();
  const [history,setHistory] = useState<RunHistory>();
  const [deleting,setDeleting] = useState<DirectorySyncSource>();
  const [writing,setWriting] = useState<Extract<DirectorySyncSource,{provider:'ldap'}>>();
  const task = useTask();
  const heading = useRef<HTMLHeadingElement>(null);
  const list = usePages<DirectorySyncSource>(sourcePath,version);
  function refreshHistory(source:DirectorySyncSource) {
    setHistory(current=>({source,version:(current?.version ?? 0)+1}));
  }
  function queue(source:DirectorySyncSource) {
    void task.run(async()=>{
      await command(sourcePath+'/'+source.id+'/sync');
      refreshHistory(source);
    },'directory-sync.queued');
  }
  function closeEditor() {
    setEditing(undefined);
    heading.current?.focus();
  }
  function remove(source:DirectorySyncSource) {
    void task.run(async()=>{
      await command(sourcePath+'/'+source.id,'DELETE');
      setDeleting(undefined);
      setHistory(current=>current?.source.id===source.id?undefined:current);
      refresh(current=>current+1);
      heading.current?.focus();
    },'directory-sync.removed');
  }
  return <div className="directory-sync-stack">
    <section className="panel directory-sync-panel" aria-labelledby="directory-sync-sources">
      <div className="directory-sync-heading">
        <div className="directory-sync-section">
          <h2 id="directory-sync-sources" ref={heading} tabIndex={-1}>{t('directory-sync.sources')}</h2>
          <p className="muted">{t('directory-sync.sourcesHelp')}</p>
        </div>
        <button className="btn primary" disabled={!!editing} onClick={()=>{task.clear();setEditing({});setDeleting(undefined);setWriting(undefined);setHistory(undefined)}}>
          <Icon name="plus" />{t('directory-sync.newSource')}
        </button>
      </div>
      <Notice error={deleting?undefined:task.error} success={task.success} /><Notice error={list.error} />
      {!list.loaded && !list.error && <Loading />}
      {list.loaded && !list.items.length && !editing && <EmptyState icon="nodes" title={t('directory-sync.noSources')} hint={t('directory-sync.noSourcesHelp')} />}
      {list.items.length>0 && <ul className="directory-sync-records">{list.items.map(source=><li key={source.id} className="directory-sync-row">
        <div className="directory-sync-identity">
          <span className="directory-sync-mark" aria-hidden="true"><Icon name={source.provider==='scim'?'key':'nodes'} /></span>
          <div className="directory-sync-name">
            <strong>{source.name}</strong>
            <div className="directory-sync-meta">
              <span>{t(`directory-sync.provider.${source.provider}`)}</span>
              {source.provider!=='scim' && <>
                <span>{t('directory-sync.intervalSummary',{minutes:number(source.intervalMinutes)})}</span>
                <span>{t(source.credentialConfigured?'directory-sync.credentialSet':'directory-sync.credentialMissing')}</span>
              </>}
            </div>
          </div>
        </div>
        <Badge variant={source.enabled?'live':'neutral'} text={t(source.enabled?'directory-sync.enabled':'directory-sync.disabled')} />
        <div className="directory-sync-actions">
          {source.provider!=='scim' && <>
            <button className="text-btn" type="button" disabled={task.busy || !source.enabled}
              onClick={()=>queue(source)}>{t('directory-sync.sync')}</button>
            <button className="text-btn" type="button" aria-expanded={history?.source.id===source.id}
              onClick={()=>setHistory(current=>current?.source.id===source.id?undefined:{source,version:0})}>
              {t('directory-sync.history')}
            </button>
          </>}
          {source.provider==='ldap' && source.config.mode==='read-write' && <button className="text-btn" type="button"
            disabled={task.busy || !source.enabled} aria-expanded={writing?.id===source.id} onClick={()=>{
              task.clear();
              setEditing(undefined);
              setDeleting(undefined);
              setHistory(undefined);
              setWriting(source);
            }}>{t('directory-sync.write')}</button>}
          <button className="btn" type="button" disabled={task.busy}
            aria-expanded={editing?.source?.id===source.id}
            onClick={()=>{task.clear();setDeleting(undefined);setWriting(undefined);setHistory(undefined);setEditing({source})}}>{t('directory-sync.editSource')}</button>
          <button className="icon-btn danger" type="button" disabled={task.busy}
            aria-label={t('directory-sync.removeTitle',{name:source.name})}
            aria-expanded={deleting?.id===source.id}
            onClick={()=>{task.clear();setEditing(undefined);setWriting(undefined);setHistory(undefined);setDeleting(source)}}><Icon name="archive" /></button>
        </div>
      </li>)}</ul>}
      {list.hasMore && <button className="text-btn" type="button" disabled={list.busy} onClick={list.more}>{t('workspace.more')}</button>}
      {list.items.some(source=>source.provider==='scim') && <div className="directory-sync-scim">
        <Icon name="key" />
        <div>
          <strong>{t('directory-sync.scimUrl')}</strong>
          <code dir="ltr">{scimPath}</code>
          <p className="muted">{t('directory-sync.scimHelp')}</p>
          <Link to="/admin/service-accounts">{t('directory-sync.serviceAccountLink')}</Link>
        </div>
      </div>}
    </section>
    {editing && <SourceForm key={editing.source?.id ?? 'new'} source={editing.source} cancel={closeEditor}
      done={source=>{
        setHistory(current=>current?.source.id===source.id?{source,version:current.version+1}:current);
        refresh(current=>current+1);
        closeEditor();
      }} />}
    {deleting && <section className="panel directory-sync-panel" aria-labelledby="directory-sync-delete">
      <h2 id="directory-sync-delete">{t('directory-sync.removeTitle',{name:deleting.name})}</h2>
      <p className="muted">{t('directory-sync.removeHelp')}</p>
      <Notice error={task.error} />
      <div className="button-row">
        <button className="btn danger" type="button" disabled={task.busy} onClick={()=>remove(deleting)}>{t('directory-sync.removeSource')}</button>
        <button className="btn" type="button" disabled={task.busy} autoFocus onClick={()=>{setDeleting(undefined);heading.current?.focus()}}>
          {t('workspace.cancel')}
        </button>
      </div>
    </section>}
    {writing && <LdapWrite key={'write:'+writing.id} source={writing} queued={()=>refreshHistory(writing)}
      close={()=>{setWriting(undefined);heading.current?.focus()}} />}
    {history && <RunList key={'history:'+history.source.id} history={history} close={()=>{setHistory(undefined);heading.current?.focus()}} />}
  </div>;
}

function RunList({history,close}:{history:RunHistory;close:()=>void}) {
  const {t,date,number} = useText();
  const runs = usePages<DirectorySyncRun>(sourcePath+'/'+history.source.id+'/runs',history.version,{polling:runPolling});
  const [report,setReport] = useState<string>();
  const reportId = useId();
  const reportTrigger = useRef<HTMLButtonElement|null>(null);
  function closeReport() {
    setReport(undefined);
    reportTrigger.current?.focus();
  }
  return <><section className="panel directory-sync-panel" aria-labelledby="directory-sync-runs">
    <div className="directory-sync-heading">
      <h2 id="directory-sync-runs">{t('directory-sync.historyFor',{name:history.source.name})}</h2>
      <button className="icon-btn" type="button" aria-label={t('integrations.close')} onClick={close}><Icon name="close" /></button>
    </div>
    <Notice error={runs.error} />
    {!runs.loaded && !runs.error && <Loading />}
    {runs.loaded && !runs.items.length && <EmptyState icon="audit" title={t('directory-sync.noRun')} hint={t('directory-sync.noRunHelp')} />}
    {runs.items.length>0 && <ul className="directory-sync-records" aria-live="polite">{runs.items.map(run=>{
      const finished = run.finishedAt && t('directory-sync.runFinished',{time:date(run.finishedAt)});
      return <li key={run.id} className="directory-sync-row">
        <div className="directory-sync-name">
          <strong>{t(`directory-sync.kind.${run.kind}`)}</strong>
          <span className="directory-sync-meta">{date(run.startedAt ?? run.requestedAt)}</span>
          {finished && <span className="directory-sync-meta">{finished}</span>}
          <p className="muted">{t('directory-sync.runCounts',{created:number(run.created),updated:number(run.updated),deactivated:number(run.deactivated)})}</p>
          {run.status==='blocked' && <p className="muted">{t('directory-sync.runBlocked')}</p>}
          {run.status==='failed' && <p className="muted">{t('directory-sync.runFailed')}</p>}
        </div>
        <div className="directory-sync-actions">
          <Badge variant={run.status==='succeeded'?'live':'neutral'} text={t(`directory-sync.run.${run.status}`)} />
          {run.conflicts>0 && <button className="text-btn" type="button" aria-expanded={report===run.id}
            aria-controls={report===run.id?reportId:undefined} onClick={event=>{
              if (report===run.id) closeReport();
              else {
                reportTrigger.current = event.currentTarget;
                setReport(run.id);
              }
            }}>{t('directory-sync.conflictCount',{count:number(run.conflicts)})}</button>}
        </div>
      </li>;
    })}</ul>}
    {runs.hasMore && <button className="text-btn" type="button" disabled={runs.busy} onClick={runs.more}>{t('workspace.more')}</button>}
  </section>
  {report && <Conflicts key={report} id={reportId} sourceId={history.source.id} runId={report} close={closeReport} />}
  </>;
}
