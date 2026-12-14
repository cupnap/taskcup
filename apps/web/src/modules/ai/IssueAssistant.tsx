import {useRef,useState} from 'react';
import {createIssueLinkSchema,issueHierarchyLevel,type Issue,type IssueConfigDirection,type IssueLink} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {EmptyState,Field,Input,Loading,Notice} from '../../ui/components';
import {usePages,useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {useSiteFeature} from '../admin-settings/presentation';
import {issuePath} from '../issues/api';
import {IssueDialog,More} from '../issues/common';
import {openIssueCreator} from '../issues/Toolbar';
import {AiRelatedResources} from './Search';
import {AiSimilarMatches,type SimilarIssue} from './SimilarIssues';
import {useAiAvailability} from './availability';
import {AiJobStatus,AiOutputCopy,useAiJob} from './jobs';

const actions={
  summary:'ai.prepareSummary',
  breakdown:'ai.prepareBreakdown',
  definition:'ai.prepareDefinition',
  similar:'ai.prepareSimilar',
  relatedResources:'ai.feature.relatedResources',
} as const;
type IssueFeature=keyof typeof actions;
const issueFeatures=Object.keys(actions) as IssueFeature[];

export function AiIssueAssistant({issue,refresh}:{issue:Issue;refresh:()=>void}) {
  const {t}=useText();
  const {features}=useAiAvailability();
  const subtasksEnabled=useSiteFeature('subtasks');
  const canCreateChild=!issue.type.subtask && issue.actions.includes('issue.create') &&
    (subtasksEnabled || issueHierarchyLevel(issue.type)>0);
  const allowed=issueFeatures.filter(action=>features.includes(action) &&
    (action!=='breakdown' || canCreateChild));
  const trigger=useRef<HTMLButtonElement>(null);
  const [open,setOpen]=useState(false);
  if (!allowed.length) return null;
  function close() {
    setOpen(false);
    requestAnimationFrame(()=>trigger.current?.focus());
  }
  return <>
    <button ref={trigger} type="button" className="btn issue-small-button" aria-haspopup="dialog"
      onClick={()=>setOpen(true)}><Icon name="bot"/>{t('ai.assistant')}</button>
    {open && <IssueDialog title={t('ai.assistant')} close={close}>
      <Actions issue={issue} allowed={allowed} refresh={refresh}/>
    </IssueDialog>}
  </>;
}

function Actions({issue,allowed,refresh}:{issue:Issue;allowed:IssueFeature[];refresh:()=>void}) {
  const {t}=useText();
  const [selected,setSelected]=useState<IssueFeature>();
  const action=selected && allowed.includes(selected) ? selected : allowed[0]!;
  return <div className="ai-dialog-panel">
    <Field label={t('ai.action')}>
      <select data-initial-focus value={action} onChange={event=>{
        setSelected(allowed.find(value=>value===event.currentTarget.value));
      }}>
        {allowed.map(value=><option key={value} value={value}>{t(`ai.feature.${value}`)}</option>)}
      </select>
    </Field>
    {action==='relatedResources' ? <AiRelatedResources issueKey={issue.key}/> :
      <Generate key={action} issue={issue} feature={action} refresh={refresh}/>}
  </div>;
}

function Generate({issue,feature,refresh}:{issue:Issue;feature:Exclude<IssueFeature,'relatedResources'>;refresh:()=>void}) {
  const {t,locale}=useText();
  const [term,setTerm]=useState('');
  const job=useAiJob();
  const output=job.output;
  return <>
    <form className="ai-dialog-panel" onSubmit={event=>{
      event.preventDefault();
      const input={issueKey:issue.key,language:locale};
      if (feature==='definition') job.run({...input,feature,term});
      else if (feature==='similar') job.run({...input,feature});
      else job.run({...input,feature});
    }}>
      {feature==='definition' && <Input label={t('ai.term')} placeholder={t('ai.termExample')}
        value={term} onChange={event=>setTerm(event.currentTarget.value)} maxLength={500} required/>}
      <div className="ai-actions">
        <button className="btn primary" type="submit" disabled={job.busy || feature==='definition'&&!term.trim()}>
          <Icon name="bot"/>{t(actions[feature])}
        </button>
      </div>
    </form>
    <AiJobStatus busy={job.busy} error={job.error}/>
    {(output?.feature==='summary' || output?.feature==='definition') && <div className="ai-output">
      <p className="ai-result" role="status">{output.text}</p>
      <p className="muted">{t('ai.review')}</p>
      <div className="ai-actions"><AiOutputCopy text={output.text}/></div>
    </div>}
    {output?.feature==='breakdown' && <div className="ai-output">
      <ul className="ai-result-list" aria-label={t('ai.feature.breakdown')}>
        {output.items.map((item,index)=><li key={index}>
          <strong>{item.title}</strong><p>{item.description}</p>
          <button type="button" className="text-btn" onClick={()=>
            openIssueCreator({projectId:issue.projectId,parent:issue,title:item.title,description:item.description})}>
            {t('ai.openChildDraft')}
          </button>
        </li>)}
      </ul>
      <p className="muted">{t('ai.review')}</p>
      <div className="ai-actions">
        <AiOutputCopy text={output.items.map(item=>item.title+'\n'+item.description).join('\n\n')}/>
      </div>
    </div>}
    {output?.feature==='similar' && <Similar issue={issue} items={output.items} refresh={refresh}/>}
  </>;
}

function Similar({issue,items,refresh}:{issue:Issue;items:SimilarIssue[];refresh:()=>void}) {
  const {t}=useText();
  const linksEnabled=useSiteFeature('links');
  const canLink=linksEnabled && issue.actions.includes('link.manage');
  const [selected,setSelected]=useState<SimilarIssue>();
  const linkTrigger=useRef<HTMLButtonElement>(null);
  function closeLink() {
    setSelected(undefined);
    requestAnimationFrame(()=>linkTrigger.current?.focus());
  }
  if (!items.length) return <EmptyState icon="search" title={t('ai.similarEmpty')} hint={t('ai.similarEmptyHint')}/>;
  return <>
    <AiSimilarMatches items={items} action={canLink?item=>
      <button type="button" className="text-btn" onClick={event=>{
        linkTrigger.current=event.currentTarget;
        setSelected(item);
      }}>{t('issues.addLink')}</button>:undefined}/>
    {canLink && selected && <LinkMatch key={selected.id} issue={issue} target={selected} refresh={refresh}
      close={closeLink}/>}
  </>;
}

function LinkMatch({issue,target,refresh,close}:{issue:Issue;target:SimilarIssue;refresh:()=>void;close:()=>void}) {
  const {t,lookup}=useText();
  const path=issuePath(issue.key)+'/links';
  const types=usePages<IssueConfigDirection>(path+'/types');
  const [key,setKey]=useState('');
  const task=useTask();
  const chosen=key || types.items.find(type=>type.key==='relates')?.key || types.items[0]?.key;
  return <form className="ai-dialog-panel ai-draft-assistant" onSubmit={event=>{
    event.preventDefault();
    if (!chosen) return;
    void task.run(async()=>{
      await send<IssueLink>(path,'POST',createIssueLinkSchema,{targetKey:target.key,type:chosen});
      refresh();
      close();
    });
  }}>
    <strong>{target.key} {target.title}</strong>
    <Notice error={types.error??task.error}/>
    {!types.loaded && !types.error && <Loading/>}
    {types.items.length>0 && <Field label={t('issues.linkType')}>
      <select autoFocus value={chosen??''} onChange={event=>setKey(event.currentTarget.value)}>
        {types.items.map(type=><option key={type.key} value={type.key}>
          {(type.legacyLabel && lookup('issues.link.'+type.key)) || type.label}
        </option>)}
      </select>
    </Field>}
    {types.hasMore && <More busy={types.busy} more={types.more}/>}
    {types.loaded && !types.items.length && <p className="muted">{t('issues.noLinkTypes')}</p>}
    <div className="ai-actions">
      <button className="btn primary" type="submit" disabled={!chosen || task.busy}>{t('issues.addLink')}</button>
      <button className="btn" type="button" disabled={task.busy} onClick={close}>{t('issues.cancel')}</button>
    </div>
  </form>;
}
