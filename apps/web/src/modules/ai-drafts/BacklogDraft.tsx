import {issuePage} from '../issues/api';
import {useEffect,useRef,useState} from 'react';
import {Link} from 'react-router-dom';
import {aiApplyBacklogSchema,type AiOutput,type IssueCreation,type Project} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {Field,Notice} from '../../ui/components';
import {useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {useAiAvailability} from '../ai/availability';
import {AiJobStatus,aiJobLanguage,useAiJob} from '../ai/jobs';
import {IssueDialog} from '../issues/common';
import './style.css';

type Item=Extract<AiOutput,{feature:'backlogDraft'}>['items'][number];

export function BacklogDraftAction({project,refresh}:{project:Pick<Project,'id'|'actions'> & Partial<Pick<Project,'archived'>>;refresh?:()=>void}) {
  const projectId=project.id;
  const {features}=useAiAvailability();
  const {t}=useText();
  const [open,setOpen]=useState(false);
  const trigger=useRef<HTMLButtonElement>(null);
  if (project.archived || !features.includes('backlogDraft') ||
      !project.actions.includes('ai-drafts.apply') || !project.actions.includes('issue.create')) return null;
  function close() {
    setOpen(false);
    requestAnimationFrame(()=>trigger.current?.focus());
  }
  return <>
    <button type="button" className="btn" ref={trigger} onClick={()=>setOpen(true)}><Icon name="bot"/>{t('ai-drafts.specToBacklog')}</button>
    {open&&<IssueDialog title={t('ai-drafts.specToBacklog')} close={close}>
      <BacklogDraft projectId={projectId} saved={refresh} close={close}/>
    </IssueDialog>}
  </>;
}

function BacklogDraft({projectId,saved,close}:{projectId:string;saved?:()=>void;close:()=>void}) {
  const {t,locale}=useText();
  const [spec,setSpec]=useState('');
  const ai=useAiJob();
  const draft=ai.output?.feature==='backlogDraft'?ai.output:null;
  const entry=<div className="ai-draft-card">
    <Field label={t('ai-drafts.specification')}><textarea rows={5} maxLength={16000} data-initial-focus
      value={spec} onChange={event=>setSpec(event.currentTarget.value)}/></Field>
    <div className="button-row">
      <button className="btn" type="button" disabled={ai.busy||!spec.trim()} onClick={()=>
        ai.run({feature:'backlogDraft',projectId,language:aiJobLanguage(locale),prompt:spec})}>{t('ai-drafts.draftBacklog')}</button>
    </div>
    <AiJobStatus busy={ai.busy} error={ai.error}/>
  </div>;
  return <div className="ai-draft-card ai-backlog-draft">
    {draft?<details className="ai-draft-source">
      <summary>{t('ai-drafts.sourceSpec')}</summary>{entry}
    </details>:entry}
    {draft&&ai.id&&<Review key={ai.id} projectId={projectId} jobId={ai.id} items={draft.items} saved={saved} close={close}/>}
  </div>;
}

function Review({projectId,jobId,items,saved,close}:{
  projectId:string;jobId:string;items:Item[];saved?:()=>void;close:()=>void;
}) {
  const {t,number}=useText();
  const [selection,setSelection]=useState(()=>new Set(items.keys()));
  const [fields,setFields]=useState(items);
  const [created,setCreated]=useState<IssueCreation[]>();
  const heading=useRef<HTMLHeadingElement>(null);
  const task=useTask();
  useEffect(()=>{heading.current?.focus();},[created]);
  function toggle(index:number,selected:boolean) {
    setSelection(previous=>{
      const next=new Set(previous);
      if (selected) next.add(index);
      else {
        next.delete(index);
        items.forEach((item,i)=>{if (item.epicIndex===index) next.delete(i);});
      }
      return next;
    });
  }
  function edit(index:number,field:'title'|'description',value:string) {
    setFields(previous=>previous.map((item,i)=>i===index?{...item,[field]:value}:item));
  }
  if (created) return <section className="ai-draft-card">
    <h3 tabIndex={-1} ref={heading}>{t('ai-drafts.backlogCreated',{count:number(created.length)})}</h3>
    <ul className="ai-result-list">{created.map(issue=><li key={issue.key}>
      {'hiddenBySecurity' in issue
        ?t('ai-drafts.createdLabel',{key:issue.key,title:issue.message})
        :<Link to={issuePage(issue.key)}>{t('ai-drafts.createdLabel',{key:issue.key,title:issue.title})}</Link>}
    </li>)}</ul>
    <div className="button-row"><button type="button" className="btn" onClick={close}>{t('ai-drafts.done')}</button></div>
  </section>;
  const indexes=[...selection].sort((a,b)=>a-b);
  const invalid=!indexes.length||indexes.some(index=>!fields[index]?.title.trim()||!fields[index]?.description.trim());
  return <form className="ai-draft-review" onSubmit={event=>{
    event.preventDefault();
    void task.run(async()=>{
      const edits=indexes.flatMap(index=>{
        const item=fields[index]!;
        return item===items[index]?[]:[{index,title:item.title,description:item.description}];
      });
      const {items:result}=await send<{items:IssueCreation[]}>(
        '/projects/'+projectId+'/ai-drafts/'+jobId+'/backlog','POST',aiApplyBacklogSchema,{confirm:true,indexes,edits},
      );
      setCreated(result);
      saved?.();
    });
  }}>
    <h3 tabIndex={-1} ref={heading}>{t('ai-drafts.reviewBacklog')}</h3>
    <p className="muted">{t('ai-drafts.reviewBacklogHint')}</p>
    <ol className="ai-draft-items">{fields.map((item,index)=>{
      const parent=item.epicIndex===undefined?undefined:fields[item.epicIndex];
      const parentRequired=item.epicIndex!==undefined&&!selection.has(item.epicIndex);
      const selected=selection.has(index);
      return <li key={index}>
        <label className="ai-check"><input type="checkbox" checked={selected} disabled={parentRequired||task.busy}
          onChange={event=>toggle(index,event.currentTarget.checked)}/>
          <span>{t('ai-drafts.itemLabel',{kind:t(item.kind==='epic'?'ai-drafts.epic':'ai-drafts.story'),title:item.title})}</span></label>
        {parent&&<small>{t('ai-drafts.parentEpic',{title:parent.title})}</small>}
        {selected&&<>
          <Field label={t('ai-drafts.workTitle')}><input required disabled={task.busy} maxLength={255} value={item.title}
            onChange={event=>edit(index,'title',event.currentTarget.value)}/></Field>
          <Field label={t('ai-drafts.workDescription')}><textarea required disabled={task.busy} rows={2} maxLength={4000} value={item.description}
            onChange={event=>edit(index,'description',event.currentTarget.value)}/></Field>
        </>}
      </li>;
    })}</ol>
    <Notice error={task.error}/>
    <div className="button-row"><button className="btn primary" disabled={invalid||task.busy}>
      {t('ai-drafts.confirmBacklog',{count:number(indexes.length)})}
    </button></div>
  </form>;
}
