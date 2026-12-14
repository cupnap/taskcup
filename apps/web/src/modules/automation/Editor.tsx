import {useEffect,useRef,useState} from 'react';
import {aiApplyAutomationSchema,automationRuleInputSchema,automationRuleUpdateSchema,type AutomationInput,type AutomationRule,type PluginProcessCatalogEntry,
  type RosterMember,type User} from '@taskcup/shared';
import {send} from '../../client';
import {useSession} from '../../session';
import {useText} from '../../i18n';
import {Field,Input,Loading,Notice} from '../../ui/components';
import {Icon} from '../../ui/icon';
import {usePages,useResource,useTask} from '../../ui/hooks';
import {AutomationPrompt} from '../ai-drafts/AutomationPrompt';
import {useIssueOptions} from '../issues/api';
import {More} from '../issues/common';
import {ProjectSet} from '../policies/controls';
import {Choice,IdField,Toggle,useWords} from './controls';
import {Steps,initialStep} from './Steps';
import {TriggerFields} from './Trigger';

function ruleInput(rule?:AutomationRule):AutomationInput {
  if(!rule) return {name:'',enabled:true,notifyOnError:true,allowRuleTrigger:false,trigger:{kind:'events',events:['issue.created']},steps:[initialStep('comment')]};
  const {name,enabled,actorId,actorMode,ownerId,scope,notifyOnError,allowRuleTrigger,trigger,steps,folder,labels}=rule;
  return {name,enabled,actorId,actorMode,ownerId,scope,notifyOnError,allowRuleTrigger,trigger,steps,folder,labels};
}
function addedLabels(existing:string[],input:string) {
  return [...new Set([...existing,...input.split(',').map(label=>label.trim()).filter(Boolean)])];
}
export function Editor({path,projectId,rule,initial,close,saved}:{path:string;projectId?:string;rule?:AutomationRule;
  initial?:AutomationInput;close:()=>void;saved:()=>void}) {
  const w=useWords();
  const {user}=useSession();
  const {number,t}=useText();
  const [draft,setDraft]=useState(()=>initial ?? ruleInput(rule));
  const [labelInput,setLabelInput]=useState('');
  const labels=draft.labels ?? [];
  const [proposal,setProposal]=useState<string>();
  const [invalid,setInvalid]=useState<string>();
  const name=useRef<HTMLInputElement>(null);
  useEffect(()=>{name.current?.focus();},[]);
  const task=useTask();
  const scopeProject=projectId??rule?.projectId??undefined;
  const pickProject=scopeProject??(draft.scope?.kind==='projects'?draft.scope.projectIds[0]:undefined);
  const registry=useResource<{key:string;label?:string}[]>(path.replace(/\/rules$/,'/fields'));
  const pluginActions=usePages<PluginProcessCatalogEntry>(path.replace(/\/rules$/,'/plugin-actions'));
  const options=useIssueOptions(pickProject);
  const members=usePages<RosterMember>(pickProject?'/projects/'+pickProject+'/members':null);
  const users=usePages<User>(pickProject?null:'/users');
  const list=pickProject?members:users;
  const people=pickProject?members.items.filter(u=>u.active).map(u=>({id:u.userId,name:u.name})):users.items.filter(u=>u.active);
  if(user&&!people.some(p=>p.id===user.id)) people.unshift({id:user.id,name:user.name});
  const canSetActor=user?.actions?.includes('automation.admin');
  const actorChoices=[{id:'automation',name:w('builtinActor')},...(canSetActor?people:people.filter(p=>p.id===user?.id))];
  const actorValue=draft.actorMode==='automation'?'automation':draft.actorId??user?.id??'';
  const ownerChoices=draft.actorMode==='automation'&&!canSetActor?people.filter(p=>p.id===user?.id):people;
  const singleProject=scopeProject??(draft.scope?.kind==='projects'&&draft.scope.projectIds.length===1?pickProject:undefined);
  const env={people,fields:registry.data,options:options.data,project:!!pickProject,projectId:singleProject,ruleProjectId:scopeProject,
    pluginActions:pluginActions.items,morePluginActions:pluginActions.hasMore?<More more={pluginActions.more} busy={pluginActions.busy}/>:null,
    directory:pickProject?'/projects/'+pickProject+'/permissions/directory':'/permissions/directory',more:list.hasMore?<More more={list.more} busy={list.busy}/>:null};
  function patch(v:Partial<AutomationInput>) {setDraft(old=>({...old,...v}));setInvalid(undefined);}
  async function save() {
    const parsed=automationRuleInputSchema.safeParse({...draft,folder:draft.folder?.trim()||null,labels:addedLabels(labels,labelInput)});
    if(!parsed.success) {
      const first=parsed.error.issues[0]?.path;
      setInvalid(first?.[0]==='steps'&&typeof first[1]==='number'?w('invalidStep',{n:number(first[1]+1)}):w('invalid'));
      return;
    }
    await task.run(async()=>{
      if(rule) await send(path+'/'+rule.id,'PUT',automationRuleUpdateSchema,{...parsed.data,version:rule.version});
      else if(proposal&&projectId) await send('/projects/'+projectId+'/ai-drafts/'+proposal+'/automation','POST',
        aiApplyAutomationSchema,{confirm:true,rule:parsed.data});
      else await send(path,'POST',automationRuleInputSchema,parsed.data);
      saved();
    });
  }
  function addLabels() {
    patch({labels:addedLabels(labels,labelInput)});
    setLabelInput('');
  }
  return <form className="automation-editor" onSubmit={e=>{e.preventDefault();void save();}}>
    <header className="automation-heading"><h2>{w(rule?'editRule':'createRule')}</h2>
      <button type="button" className="text-btn" onClick={close}>{w('back')}</button></header>
    {!rule&&projectId&&!proposal&&<AutomationPrompt projectId={projectId} apply={(id,generated)=>{
      setDraft(generated);setProposal(id);setInvalid(undefined);name.current?.focus();
    }}/>}
    {proposal&&<p className="muted">{t('ai-drafts.disabledOnSave')}</p>}
    <div className="automation-name"><Field label={w('name')}><input ref={name} required maxLength={120} value={draft.name}
      onChange={e=>patch({name:e.target.value})}/></Field><Toggle label={w('enable')} checked={draft.enabled} change={enabled=>patch({enabled})}/></div>
    <div className="automation-grid automation-organization">
      <Input label={w('folder')} maxLength={100} value={draft.folder??''} onChange={e=>patch({folder:e.target.value})}/>
      <div>
        <Input label={w('ruleLabels')} hint="automation.labelsHint" maxLength={2019} value={labelInput}
          onChange={e=>setLabelInput(e.target.value)} onKeyDown={e=>{
            if(e.key==='Enter'&&labelInput.trim()){e.preventDefault();addLabels();}
          }}/>
        {labelInput.trim()&&<button className="text-btn" type="button" onClick={addLabels}>{w('addLabel')}</button>}
        {!!labels.length&&<ul className="automation-labels" aria-label={w('ruleLabels')}>{labels.map(label=><li key={label}>
          <button className="automation-label-remove" type="button" aria-label={w('removeChoice',{name:label})}
            onClick={()=>patch({labels:labels.filter(entry=>entry!==label)})}>{label}<Icon name="close"/></button>
        </li>)}</ul>}
      </div>
    </div>
    {rule&&draft.actorMode!=='automation'&&draft.actorId!==user?.id&&!user?.actions?.includes('automation.admin')&&
      <button type="button" className="btn" onClick={()=>patch({actorId:user?.id})}>{w('takeActor')}</button>}
    <TriggerFields value={draft.trigger} change={trigger=>patch({trigger})} env={env} webhookConfigured={rule?.webhookConfigured}/>
    <Steps steps={draft.steps} change={steps=>patch({steps})} env={env}/>
    <Notice error={pluginActions.error}/>
    <details className="automation-options"><summary>{w('options')}</summary>
      {!scopeProject&&<>
        <Choice message="scope" values={['global','projects']} value={draft.scope?.kind??'global'}
          change={kind=>patch({scope:kind==='global'?{kind}:{kind,projectIds:[]}})}/>
        {draft.scope?.kind==='projects'&&<ProjectSet label={w('projects')} ids={draft.scope.projectIds} change={projectIds=>patch({scope:{kind:'projects',projectIds}})}/>}</>}
      {!list.loaded&&!list.error&&<Loading/>}
      <div className="automation-grid">
        <IdField message="actor" options={actorChoices} value={actorValue}
          change={id=>patch(id==='automation'?{actorMode:'automation',actorId:undefined,ownerId:canSetActor?draft.ownerId:user?.id}:{actorMode:'user',actorId:id})}/>
        <IdField message="owner" options={ownerChoices} value={draft.ownerId??user?.id??''} change={ownerId=>patch({ownerId})}/>
      </div>{draft.actorMode==='automation'&&<small>{w(scopeProject?'accountHint':'globalAccountHint')}</small>}{env.more}<Notice error={list.error??options.error??registry.error}/><Toggle label={w('notify')} checked={draft.notifyOnError} change={notifyOnError=>patch({notifyOnError})}/>
      <Toggle label={w('allowRuleTrigger')} checked={draft.allowRuleTrigger??false} change={allowRuleTrigger=>patch({allowRuleTrigger})}/>
    </details>
    {invalid&&<p role="alert" className="notice error">{invalid}</p>}<Notice error={task.error}/>
    <div className="button-row"><button className="btn primary" disabled={task.busy}>{proposal?t('ai-drafts.saveDisabled'):w('save')}</button>
      <button className="btn" type="button" onClick={close} disabled={task.busy}>{w('cancel')}</button></div>
  </form>;
}
