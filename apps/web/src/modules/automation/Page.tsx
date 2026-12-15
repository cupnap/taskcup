import {useEffect,useRef,useState} from 'react';
import {Link,useOutletContext} from 'react-router-dom';
import type {AutomationInput,AutomationRule,AutomationRun,Project} from '@taskcup/shared';
import {command} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {useProjectEvents} from '../../realtime';
import {Badge,EmptyState,Input,Loading,Notice,Title} from '../../ui/components';
import {usePages,useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {issuePage} from '../issues/api';
import {IssueDialog,More} from '../issues/common';
import {Editor} from './Editor';
import {Usage} from './Usage';
import {ImportRules,Templates} from './Library';
import {RuleTools} from './RuleTools';
import {useWords} from './controls';

export function AutomationProject() {
  const {project,base}=useOutletContext<{project:Project;base:string}>();
  return <RulesPage key={project.id} base={base+'/automation'} project={project}/>;
}
export function AutomationAdmin() {
  const {user}=useSession();
  return user?.actions?.includes('automation.admin')?<RulesPage base="/admin/automation"/>:<Notice error="FORBIDDEN"/>;
}
function RulesPage({base,project}:{base:string;project?:Project}) {
  const w=useWords();
  const {number,lookup}=useText();
  const [section,setSection]=useState<'rules'|'templates'|'runs'|'usage'>('rules');
  const [editing,edit]=useState<AutomationRule|AutomationInput|'new'>();
  const [filter,setFilter]=useState<AutomationRule>();
  const [deleting,setDeleting]=useState<AutomationRule>();
  const [tools,setTools]=useState<AutomationRule>();
  const [importing,setImporting]=useState(false);
  const [imported,setImported]=useState<number>();
  const [filters,setFilters]=useState({folder:'',label:''});
  const [version,refresh]=useState(0);
  const focusAfter=useRef<string|undefined>(undefined);
  const buttons=useRef(new Map<string,HTMLButtonElement>());
  const task=useTask();
  const query=new URLSearchParams();
  for(const [key,value] of Object.entries(filters)) if(value)query.set(key,value);
  const filtered=query.size>0;
  const list=usePages<AutomationRule>(base+'/rules'+(filtered?'?'+query.toString():''),version);
  const folders=new Map<string|null,AutomationRule[]>();
  for(const entry of list.items) {
    const folder=entry.folder??null;
    const items=folders.get(folder)??[];
    items.push(entry);
    folders.set(folder,items);
  }
  function close() {edit(undefined);}
  function saved() {
    if(section==='templates')focusAfter.current='create';
    setSection('rules');
    close();
    refresh(n=>n+1);
  }
  useEffect(()=>{
    if(editing||tools||!list.loaded||!focusAfter.current) return;
    (buttons.current.get(focusAfter.current)??buttons.current.get('create'))?.focus();
    focusAfter.current=undefined;
  },[editing,list.loaded,section,tools]);
  useProjectEvents(project?.id,event=>{if(event.type==='automation.rule.changed'||event.type==='automation.run.finished') refresh(n=>n+1);},()=>refresh(n=>n+1));
  const register=(id:string)=>(el:HTMLButtonElement|null)=>{if(el) buttons.current.set(id,el);else buttons.current.delete(id);};
  const manage=!project||project.actions.includes('automation.manage')&&!project.archived;
  if(editing) return <Editor path={base+'/rules'} projectId={project?.id} rule={editing!=='new'&&'id' in editing?editing:undefined}
    initial={editing!=='new'&&!('id' in editing)?editing:undefined} close={close} saved={saved}/>;
  const actions=manage&&section==='rules'&&<div className="button-row">
    <button type="button" className="btn" onClick={()=>{setImported(undefined);setImporting(true);}}>
      <Icon name="file"/>{w('importJson')}</button>
    <button type="button" ref={register('create')} className="btn primary" onClick={()=>{focusAfter.current='create';edit('new');}}>
      <Icon name="plus"/>{w('createRule')}</button>
  </div>;
  return <section className="automation-page">
    {project
      ?<header className="automation-heading"><h2>{w('title')}</h2>{actions}</header>
      :<Title title={w('title')}>{actions}</Title>}
    <nav className="automation-nav" aria-label={w('title')}>
      {(['rules',...(manage?['templates' as const]:[]),'runs','usage'] as const).map(k=><button
        type="button" key={k} ref={register(k)}
        aria-pressed={section===k} onClick={()=>{setSection(k);setFilter(undefined);}}>{w(k)}</button>)}</nav>
    {section==='rules'&&<>
      <RuleFilters value={filters} change={setFilters}/>
      {imported!==undefined&&<p className="notice success" role="status">{w('imported',{n:number(imported)})}</p>}
      <Notice error={list.error}/>{!list.loaded&&!list.error&&<Loading/>}
      {list.loaded&&!list.items.length&&<EmptyState icon={filtered?'filter':'workflow'}
        title={w(filtered?'noFilteredRules':'empty')} hint={w(filtered?'noFilteredRulesHint':'emptyHint')}/>}
      {[...folders].map(([folder,items])=><section className="automation-folder" key={folder===null?'':folder}>
        {(folder!==null||folders.size>1)&&<h3><Icon name="folder"/>{folder??w('noFolder')}</h3>}
        <div className="automation-rows">{items.map(rule=><article key={rule.id} className="automation-rule">
        <div className="automation-rule-icon"><Icon name={rule.trigger.kind==='scheduled'?'calendar':rule.trigger.kind==='manual'?'bolt':
          rule.trigger.kind==='webhook'?'broadcast':'workflow'}/></div>
        <div className="automation-rule-name">{manage?<button className="text-btn" ref={register(rule.id)}
          onClick={()=>{focusAfter.current=rule.id;edit(rule);}}>{rule.name}</button>:<strong>{rule.name}</strong>}
          <div className="muted">{rule.trigger.kind==='events'?rule.trigger.events.map(k=>lookup('automation.'+k) ?? lookup('webhooks.event.'+k) ?? lookup(k) ?? k).join(', '):w(rule.trigger.kind)}
            <span className="automation-dot" aria-hidden="true"/>{w('stepCount',{n:number(rule.steps.length)})}
            {!project&&<><span className="automation-dot" aria-hidden="true"/>{rule.scope.kind==='global'?w('globalScope'):
              w('projectsCount',{n:number(rule.scope.projectIds.length)})}</>}</div>
          {!!rule.labels?.length&&<ul className="automation-labels" aria-label={w('ruleLabels')}>{rule.labels.map(label=>
            <li key={label}><Badge text={label}/></li>)}</ul>}
        </div>
        <Badge text={w(rule.enabled?'enabled':'disabled')} variant={rule.enabled?'live':''}/>
        <div className="automation-row-actions"><button type="button" className="icon-btn" aria-label={w('journalFor',{name:rule.name})}
          title={w('journalFor',{name:rule.name})} onClick={()=>{setFilter(rule);setSection('runs');}}><Icon name="audit"/></button>
          {manage&&<button type="button" className="icon-btn" ref={register('tools-'+rule.id)}
            aria-label={w('ruleTools',{name:rule.name})} title={w('ruleTools',{name:rule.name})}
            onClick={()=>setTools(rule)}><Icon name="dots"/></button>}
          {manage&&<button type="button" className="icon-btn" aria-label={w('removeTitle',{name:rule.name})} title={w('remove')}
            onClick={()=>setDeleting(rule)}><Icon name="close"/></button>}</div>
        </article>)}</div>
      </section>)}
      {list.hasMore&&<More busy={list.busy} more={list.more}/>}
    </>}
    {section==='templates'&&<Templates path={base+'/templates'} choose={input=>{focusAfter.current='templates';edit(input);}}/>}
    {section==='runs'&&<Journal key={base+(filter?.id??'')} base={base} rule={filter} version={version}/>}
    {section==='usage'&&<Usage base={base} editable={manage} siteSettings={!project}/>}
    {tools&&<RuleTools key={tools.id} base={base} rule={tools} close={()=>{
      focusAfter.current='tools-'+tools.id;
      setTools(undefined);
    }} changed={()=>{
      focusAfter.current='tools-'+tools.id;
      setTools(undefined);
      refresh(n=>n+1);
    }}/>}
    {importing&&<ImportRules base={base} close={()=>setImporting(false)} done={count=>{
      setImporting(false);
      setImported(count);
      setFilters({folder:'',label:''});
      refresh(n=>n+1);
    }}/>}
    {deleting&&<IssueDialog title={w('removeTitle',{name:deleting.name})} close={()=>setDeleting(undefined)}>
      <p>{w('removeHint')}</p><Notice error={task.error}/><div className="button-row">
        <button className="btn" data-initial-focus type="button" onClick={()=>setDeleting(undefined)}>{w('cancel')}</button>
        <button className="btn danger" disabled={task.busy} onClick={()=>void task.run(async()=>{
          await command(base+'/rules/'+deleting.id,'DELETE');focusAfter.current='create';setDeleting(undefined);refresh(n=>n+1);
        })}>{w('remove')}</button></div></IssueDialog>}
  </section>;
}
function RuleFilters({value,change}:{value:{folder:string;label:string};change:(value:{folder:string;label:string})=>void}) {
  const w=useWords();
  const [applied,setApplied]=useState(value);
  const [draft,setDraft]=useState(value);
  if(value!==applied){setApplied(value);setDraft(value);}
  return <details className="automation-filters"><summary><Icon name="filter"/>{w('filters')}</summary>
    <form className="automation-filter-form" onSubmit={event=>{
      event.preventDefault();
      change({folder:draft.folder.trim(),label:draft.label.trim()});
    }}>
      <Input label={w('filterFolder')} maxLength={100} value={draft.folder} onChange={e=>setDraft({...draft,folder:e.target.value})}/>
      <Input label={w('filterLabel')} maxLength={100} value={draft.label} onChange={e=>setDraft({...draft,label:e.target.value})}/>
      <div className="button-row">
        <button className="btn" type="submit">{w('applyFilters')}</button>
        <button className="btn" type="button" onClick={()=>change({folder:'',label:''})}>{w('clearFilters')}</button>
      </div>
    </form>
  </details>;
}
function Journal({base,rule,version}:{base:string;rule?:AutomationRule;version:number}) {
  const w=useWords();
  const {date,number,errorText}=useText();
  const [generation,reload]=useState(0);
  const runs=usePages<AutomationRun>(base+(rule?'/rules/'+rule.id:'')+'/runs',version+generation);
  return <div className="automation-journal"><div className="automation-heading">
    {rule&&<h3>{w('journalFor',{name:rule.name})}</h3>}
    <button type="button" className="btn" disabled={runs.busy} onClick={()=>reload(n=>n+1)}>{w('refresh')}</button></div>
    <Notice error={runs.error}/>{!runs.loaded&&!runs.error&&<Loading/>}
    {runs.loaded&&!runs.items.length&&<EmptyState title={w('noRuns')} hint={w('noRunsHint')} icon="audit"/>}
    <div className="automation-rows">{runs.items.map(run=>{
      const name=rule?.name??run.ruleName;
      return <details className="automation-run" key={run.id}><summary>
        <strong>{name}</strong><Badge text={w(run.status)} variant={run.status==='failed'?'danger':run.status==='success'?'live':''}/>
        <time dateTime={run.createdAt}>{date(run.createdAt)}</time><small>{w('stepCount',{n:number(run.steps)})}</small></summary>
        <div className="automation-run-details">
          {run.code&&<p>{errorText(run.code)}</p>}{run.issueKey?<Link dir="ltr" to={issuePage(run.issueKey)}>{run.issueKey}</Link>:run.issueId&&<p>{w('issueId')} <code dir="ltr">{run.issueId}</code></p>}
          {!!run.trace.length&&<ol>{run.trace.map((entry,i)=><li key={i}>{entry.kind?w('joined',{label:w('step',{n:number(entry.step+1)}),kind:w(entry.kind)}):w('step',{n:number(entry.step+1)})}
            {entry.outcome&&entry.outcome!=='completed'&&<Badge text={w(entry.outcome)} variant="danger"/>}
            {entry.issueKey?<Link dir="ltr" to={issuePage(entry.issueKey)}>{entry.issueKey}</Link>:entry.issueId&&<code dir="ltr">{entry.issueId}</code>}
            {entry.message&&<p className="automation-log-message">{entry.message}</p>}</li>)}</ol>}
        </div></details>;
    })}</div>
    {runs.hasMore&&<More busy={runs.busy} more={runs.more}/>}
  </div>;
}
