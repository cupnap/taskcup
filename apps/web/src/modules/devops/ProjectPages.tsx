import type { DevopsProjectItem, Project, VcsDevelopmentItem } from '@taskcup/shared';
import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useOutletContext, useSearchParams } from 'react-router-dom';
import { command } from '../../client';
import { useText, type MessageKey } from '../../i18n';
import { Badge, EmptyState, Field, Input, Loading, Notice, Title } from '../../ui/components';
import { usePages, useTask } from '../../ui/hooks';
import { Icon, type IconName } from '../../ui/icon';
import { issuePage } from '../issues/api';
import { IssueDialog, More } from '../issues/common';
import { RecordRow, useDevopsRevision } from './Records';

const codeKinds = ['request','branch','commit','build','flag'] as const;
type CodeKind = typeof codeKinds[number];
type ProjectContext = {project:Project;base:string};
type Vulnerability = Extract<DevopsProjectItem,{kind:'vulnerability'}>;

const codeLabels = {
  request:'vcs.requests', branch:'vcs.branches', commit:'vcs.commits',
  build:'devops.kind.build', flag:'devops.kind.flag',
} satisfies Record<CodeKind, MessageKey>;
const icons = {code:'git',deployments:'layers',security:'shield'} satisfies Record<string, IconName>;

function GitRecord({item}: {item:VcsDevelopmentItem}) {
  const {t,date} = useText();
  const title = item.kind==='branch' ? item.name : item.kind==='commit' ? item.message || item.sha.slice(0,10) : item.title;
  const at = item.kind==='request' ? item.updatedAt : item.kind==='commit' ? item.createdAt : null;
  return <li className="devops-record">
    <div className="devops-record-main">
      <div className="devops-record-title">
        {item.url ? <a href={item.url} target="_blank" rel="noreferrer">{title}</a> : <strong>{title}</strong>}
        {item.kind==='request' && <Badge variant={item.status==='open' || item.status==='merged' ? 'live' : 'neutral'}
          text={t(`vcs.request.${item.status}`)}/>}
      </div>
      <div className="devops-record-meta">
        <span>{t(`vcs.provider.${item.repository.provider}`)}</span><span>{item.repository.name}</span>
        {item.kind==='commit' && <code>{item.sha.slice(0,8)}</code>}
        {item.kind!=='branch' && item.author && <span>{item.author}</span>}
        {at && <time dateTime={at}>{date(at)}</time>}
      </div>
    </div>
  </li>;
}

function ProjectEmpty({kind, base, icon}: {kind:CodeKind|'deployment'|'vulnerability';base:string;icon:IconName}) {
  const {t} = useText();
  const git = kind==='branch' || kind==='commit' || kind==='request';
  return <EmptyState icon={icon} title={t(`devops.empty.${kind}`)} hint={t(git ? 'devops.linkCode' : 'devops.linkRecords')}>
    <Link className="btn" to={git ? base+'/settings/development' : '/api-reference'}>
      {t(git ? 'devops.integrations' : 'devops.documentation')}
    </Link>
  </EmptyState>;
}

function ProjectRecords({project, base, kind, version, refresh}: {
  project:Project;base:string;kind:'build'|'deployment'|'flag'|'vulnerability';version:number;refresh:()=>void;
}) {
  const {t} = useText();
  const endpoint = base+'/devops';
  const records = usePages<DevopsProjectItem>(endpoint+'?kind='+kind,version);
  const [selected,select] = useState<Vulnerability>();
  const [created,setCreated] = useState<string>();
  const list = useRef<HTMLUListElement>(null);
  const restore = useRef<string>(undefined);
  useLayoutEffect(() => {
    if (selected || !records.loaded || !restore.current) return;
    const button = list.current?.querySelector<HTMLButtonElement>(`button[data-vulnerability="${CSS.escape(restore.current)}"]`);
    restore.current = undefined;
    if (document.activeElement===document.body) button?.focus({preventScroll:true});
  }, [selected,records.loaded,records.items]);
  const canCreate = project.actions.includes('issue.create');
  const icon = kind==='vulnerability' ? icons.security : kind==='deployment' ? icons.deployments : icons.code;
  return <>
    <Notice error={records.error}/>
    {!records.loaded && !records.error && <Loading/>}
    {records.loaded && !records.items.length && !records.error && <ProjectEmpty kind={kind} base={base} icon={icon}/>}
    {created && <p className="devops-created" role="status"><Link to={issuePage(created)}>
      {t('devops.issueCreated',{key:created})}
    </Link></p>}
    {records.items.length>0 && <ul ref={list} className="devops-records devops-project-records" aria-label={t(`devops.kind.${kind}`)}>
      {records.items.map(item => <RecordRow key={item.id} item={item} actions={
        item.kind==='vulnerability' && item.status==='open' && canCreate
          ? <button className="btn" type="button" data-vulnerability={item.id} onClick={() => {setCreated(undefined);select(item);}}>
            <Icon name="plus"/>{t('devops.createIssue')}
          </button> : undefined
      }/>)}
    </ul>}
    {records.hasMore && <More busy={records.busy} more={records.more}/>}
    {selected && <CreateSecurityIssue endpoint={endpoint} item={selected} close={() => {
      restore.current = selected.id;
      select(undefined);
    }} created={key => {
      select(undefined);
      setCreated(key);
      refresh();
    }}/>}
  </>;
}

function CreateSecurityIssue({endpoint,item,close,created}: {
  endpoint:string;item:Vulnerability;close:()=>void;created:(key:string)=>void;
}) {
  const {t} = useText();
  const task = useTask();
  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const title = form.get('title');
    const description = form.get('description');
    if (typeof title!=='string' || !title.trim()) return;
    void task.run(async () => {
      const {key} = await command<{key:string}>(endpoint+'/vulnerabilities/'+item.id+'/issues','POST',
        {title:title.trim(),description:typeof description==='string' ? description.trim() || undefined : undefined});
      created(key);
    });
  }
  return <IssueDialog title={t('devops.createIssue')} close={() => {if (!task.busy) close();}}>
    <form className="devops-create-form" onSubmit={submit}>
      <Input label={t('devops.issueTitle')} name="title" defaultValue={item.displayName.slice(0,250)}
        maxLength={250} required data-initial-focus/>
      <Field label={t('devops.issueDescription')}>
        <textarea name="description" rows={4} maxLength={10000}/>
      </Field>
      <Notice error={task.error}/>
      <div className="button-row">
        <button className="btn primary" type="submit" disabled={task.busy}>{t('issues.createIssue')}</button>
        <button className="btn" type="button" disabled={task.busy} onClick={close}>{t('workspace.cancel')}</button>
      </div>
    </form>
  </IssueDialog>;
}

function GitRecords({base,kind,version}: {base:string;kind:'branch'|'commit'|'request';version:number}) {
  const records = usePages<VcsDevelopmentItem>(base+'/devops/code?kind='+kind,version);
  const {t} = useText();
  return <>
    <Notice error={records.error}/>
    {!records.loaded && !records.error && <Loading/>}
    {records.loaded && !records.items.length && !records.error && <ProjectEmpty kind={kind} base={base} icon="git"/>}
    {records.items.length>0 && <ul className="devops-records devops-project-records" aria-label={t(codeLabels[kind])}>
      {records.items.map(item => <GitRecord key={item.id} item={item}/>)}
    </ul>}
    {records.hasMore && <More busy={records.busy} more={records.more}/>}
  </>;
}

export function CodePage() {
  const {t} = useText();
  const {project,base} = useOutletContext<ProjectContext>();
  const [params] = useSearchParams();
  const kind = codeKinds.find(value => value===params.get('kind')) ?? 'request';
  const {version,refresh} = useDevopsRevision(project.id,undefined,true);
  return <section className="devops-page">
    <Title title={t('devops.code')}>
      <button className="btn" type="button" onClick={refresh}><Icon name="sync"/>{t('devops.refresh')}</button>
    </Title>
    <nav className="devops-subnav" aria-label={t('devops.codeViews')}>
      {codeKinds.map(value => <Link key={value} to={{search:'?kind='+value}} aria-current={value===kind?'page':undefined}>
        {t(codeLabels[value])}
      </Link>)}
    </nav>
    {kind==='build' || kind==='flag' ? <ProjectRecords key={project.id+kind} base={base} project={project} kind={kind} version={version} refresh={refresh}/>
      : <GitRecords base={base} kind={kind} version={version}/>}
  </section>;
}

export function DevelopmentPage({view}: {view:'deployments'|'security'}) {
  const {t} = useText();
  const {project,base} = useOutletContext<ProjectContext>();
  const {version,refresh} = useDevopsRevision(project.id);
  const showReports = view==='deployments' && (project.readActions ?? project.actions).includes('report.view');
  return <section className="devops-page">
    <Title title={t(`devops.${view}`)}>
      <button className="btn" type="button" onClick={refresh}><Icon name="sync"/>{t('devops.refresh')}</button>
    </Title>
    {showReports && <nav className="devops-subnav" aria-label={t('report.tab')}>
      <Link to={base+'/reports?kind=deploymentFrequency'}>{t('devops.deploymentFrequency')}</Link>
      <Link to={base+'/reports?kind=cycleTime'}>{t('devops.cycleTime')}</Link>
    </nav>}
    <ProjectRecords key={project.id+view} project={project} base={base} kind={view==='deployments'?'deployment':'vulnerability'}
      version={version} refresh={refresh}/>
  </section>;
}
