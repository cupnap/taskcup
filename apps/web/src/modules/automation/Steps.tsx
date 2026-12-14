import {useState} from 'react';
import {formAutomationActions,type AutomationCondition,type AutomationStep} from '@taskcup/shared';
import {DateInput} from '../../ui/DateInput';
import {Field,Input} from '../../ui/components';
import {CommentAudience,Participant} from './Participants';
import {Icon} from '../../ui/icon';
import {useText} from '../../i18n';
import {AutomationAgentFields,agentAssignAction} from '../ai-agents/AutomationAgentFields';
import {ChatSendFields,chatSendAction} from '../chat/Automation';
import {FormActionFields} from './FormFields';
import {AppModuleConfig,AppModulePicker} from '../workflow/process-controls';
import {Choice,FieldName,IdField,StatusField,Toggle,useWords,type EditorOptions} from './controls';
import {ActionFields,actionDefaults,actionGroups,isActionName,type ActionName} from './ActionFields';

type Kind=AutomationStep['kind'];
type FormAction=(typeof formAutomationActions)[number];
type EditorKind=Kind|ActionName|typeof chatSendAction|typeof agentAssignAction|FormAction;
const isFormAction=(action:string):action is FormAction=>formAutomationActions.some(name=>name===action);

function initialCondition(kind:AutomationCondition['kind']):AutomationCondition {
  switch(kind) {
    case 'field':return {kind,field:'title',operator:'equals',value:''};
    case 'smart':return {kind,left:'{{issue.summary}}',operator:'equals',right:''};
    case 'user':return {kind,subject:'initiator',principal:'role:member'};
    case 'tql':return {kind,query:''};
    case 'related':return {kind,relation:'linked',operator:'some'};
    case 'attachments':return {kind,resource:'attachments',present:true};
  }
}
export function initialStep(kind:Kind):AutomationStep {
  switch(kind) {
    case 'if':case 'condition':return {kind,condition:initialCondition('field')};
    case 'lookupIssues':return {kind,query:''};
    case 'branch':return {kind,relation:'subtasks'};
    case 'edit':return {kind,fields:{title:''}};
    case 'create':return {kind,subtask:false,fields:{title:''}};
    case 'comment':return {kind,body:''};
    case 'assign':return {kind,mode:'fixed',users:[]};
    case 'transition':return {kind,statusId:''};
    case 'pluginAction':return {kind,pluginKey:'',moduleKey:''};
    case 'extension':return {kind,name:'',config:{}};
    case 'forEach':return {kind,variable:'item',expression:''};
    case 'variable':return {kind,name:'result',value:''};
    case 'lookupTable':return {kind,name:'table',entries:{}};
    case 'property':return {kind,key:'',value:''};
    case 'log':return {kind,message:''};
    case 'delay':return {kind,seconds:30};
    case 'reFetch':return {kind};
  }
}
function Condition({value,change,env}:{value:AutomationCondition;change:(v:AutomationCondition)=>void;env:EditorOptions}) {
  const w=useWords();
  const ops=['equals','notEquals','contains','greater','less'] as const;
  return <>
    <Choice message="conditionKind" values={['field','tql','smart','user','related','attachments']} value={value.kind} change={kind=>change(initialCondition(kind))}/>
    {value.kind==='field'&&<>
      <FieldName fields={env.fields} value={value.field} change={field=>change({...value,field})}/>
      <Choice message="operator" values={[...ops,'empty']} value={value.operator} text={v=>w(v==='empty'?'emptyValue':v)} change={operator=>change({...value,operator})}/>
      {value.operator!=='empty'&&<Input label={w('value')} value={value.value} onChange={e=>change({...value,value:e.target.value})}/>}</>}
    {value.kind==='smart'&&<>
      <Input dir="ltr" label={w('left')} value={value.left} onChange={e=>change({...value,left:e.target.value})}/>
      <Choice message="operator" values={[...ops,'matches']} value={value.operator} change={operator=>change({...value,operator})}/>
      <Input dir={value.right.includes('{{') ? 'ltr' : undefined} label={w('right')} value={value.right} onChange={e=>change({...value,right:e.target.value})}/></>}
    {value.kind==='user'&&<>
      <Choice message="subject" value={value.subject} values={['actor','initiator','assignee','reporter']} change={subject=>change({...value,subject})}/>
      <Participant principal={value.principal} change={principal=>change({...value,principal})} env={env}/></>}
    {value.kind==='tql'&&<Input dir="ltr" label={w('tql')} required value={value.query} onChange={e=>change({...value,query:e.target.value})}/>}
    {value.kind==='related'&&<>
      <Choice message="relation" values={['subtasks','parent','epic','stories','linked']} value={value.relation} change={relation=>change({...value,relation})}/>
      <Choice message="relatedOperator" values={['some','none',value.operator==='matchesAll'?'matchesAll':'all','matchesSome']} value={value.operator}
        change={operator=>change({...value,operator,query:operator==='some'?undefined:value.query})}/>
      {value.operator!=='some'&&<Input dir="ltr" label={w('tql')} value={value.query??''} required={value.operator.startsWith('matches')}
        placeholder={value.operator==='none'?w('relatedNoneQueryHint'):value.operator==='all'?w('relatedAllQueryHint'):undefined}
        onChange={e=>change({...value,query:e.target.value||undefined})}/>}
    </>}
    {value.kind==='attachments'&&<>
      <Field label={w('resource')}><select value={value.resource} onChange={()=>change({...value,resource:'attachments'})}>
        <option value="attachments">{w('itemAttachments')}</option>
        <option value="forms" disabled>{w('formsUnavailable')}</option>
      </select></Field>
      <Choice message="availability" values={['present','absent']} value={value.present?'present':'absent'}
        change={presence=>change({...value,present:presence==='present'})}/>
    </>}
  </>;
}

function scalarText(value:unknown) {
  return typeof value==='string'||typeof value==='number'||typeof value==='boolean'?String(value):'';
}
function ValueEditor({name,value,change,env}:{name:string;value:unknown;change:(v:unknown)=>void;env:EditorOptions}) {
  const w=useWords();
  const [expression,setExpression]=useState(typeof value==='string'&&value.includes('{{'));
  const optionType=name==='priorityId'||name==='statusId'||name==='typeId'||name==='assigneeId'||name==='dueDate';
  const mode=optionType&&<Toggle label={w('useSmart')} checked={expression} change={enabled=>{
    setExpression(enabled);change(enabled?'{{issue.'+name+'}}':name==='dueDate'||name==='assigneeId'?null:'');
  }}/>;
  if(mode&&expression) return <div><Input dir="ltr" label={w('value')} value={scalarText(value)} required onChange={e=>change(e.target.value)}/>{mode}</div>;
  if(name==='dueDate') return <div><DateInput label={w('dueDate')} value={scalarText(value)} onValueChange={v=>change(v||null)}/>{mode}</div>;
  if(name==='extensions'||(value!==null&&typeof value==='object'&&name!=='labels')) return <Field label={w('value')}><textarea dir="ltr"
    defaultValue={JSON.stringify(value,null,2)} onChange={e=>{
      try {const parsed:unknown=JSON.parse(e.target.value);change(parsed);e.target.setCustomValidity('');}
      catch {e.target.setCustomValidity(w('invalid'));}
    }}/></Field>;
  if(name==='labels') return <Input label={w('labels')} value={Array.isArray(value)?value.join(','):scalarText(value)}
    onChange={e=>change(e.target.value.split(','))}/>;
  const options=name==='priorityId'?env.options?.priorities:name==='typeId'?env.options?.types:name==='statusId'?env.options?.statuses:
    name==='assigneeId'?env.people:undefined;
  if(options) return <div><IdField message="value" options={options} value={scalarText(value)} change={id=>change(id||null)} optional={name==='assigneeId'}/>{mode}</div>;
  return <div><Input label={w('value')} value={scalarText(value)} onChange={e=>change(e.target.value)}/>{mode}</div>;
}

function MappedFields({fields,change,env,config=false,limit=50}:{fields:Record<string,unknown>;change:(v:Record<string,unknown>)=>void;
  env:EditorOptions;config?:boolean;limit?:number}) {
  const w=useWords();
  const rows=Object.entries(fields);
  return <div className="automation-field-map">{rows.map(([name,value],index)=><div key={index} className="automation-map-row">
    {config?<Input dir="ltr" label={w('key')} value={name} required maxLength={100}
      onChange={e=>{const next=e.target.value;if(!Object.hasOwn(fields,next)) change(Object.fromEntries(rows.map((row,i)=>i===index?[next,value]:row)));}}/>:
      <FieldName value={name} disabled={Object.keys(fields).filter(key=>key!==name)} change={next=>{
        if(!Object.hasOwn(fields,next)) change(Object.fromEntries(rows.map((row,i)=>i===index?[next,value]:row)));
      }}/>}
    {config?<Input label={w('value')} value={scalarText(value)} maxLength={4000} onChange={e=>change({...fields,[name]:e.target.value})}/>:
      <ValueEditor key={name} env={env} name={name} value={value} change={v=>change({...fields,[name]:v})}/>}
    <button type="button" className="icon-btn" aria-label={w('deleteInput')} onClick={()=>change(Object.fromEntries(rows.filter((_,i)=>i!==index)))}><Icon name="close"/></button>
  </div>)}<button className="text-btn" type="button" disabled={Object.hasOwn(fields,'')||rows.length>=limit}
    onClick={()=>change({...fields,'':''})}>{w(config?'addParameter':'addField')}</button></div>;
}
function stringMap(fields:Record<string,unknown>) {
  return Object.fromEntries(Object.entries(fields).map(([key,value])=>[key,scalarText(value)]));
}
function StepFields({s,change,env}:{s:AutomationStep;change:(v:AutomationStep)=>void;env:EditorOptions}) {
  const w=useWords();
  const variable={dir:'ltr',required:true,maxLength:40,pattern:'[a-zA-Z][a-zA-Z0-9_]*'};
  switch(s.kind) {
    case 'if':case 'condition':return <Condition env={env} value={s.condition} change={condition=>change({...s,condition})}/>;
    case 'lookupIssues':return <Input dir="ltr" label={w('tql')} hint="automation.lookupHint" required value={s.query} onChange={e=>change({...s,query:e.target.value})}/>;
    case 'branch':return <>
      <Choice message="relation" values={['subtasks','parent','epic','stories','linked','created','tql']} value={s.relation} change={relation=>change({...s,relation})}/>
      {s.relation==='tql'&&<Input dir="ltr" label={w('tql')} required value={s.query??''} onChange={e=>change({...s,query:e.target.value})}/>}</>;
    case 'forEach':return <>
      <Input label={w('loopVariable')} {...variable} value={s.variable} onChange={e=>change({...s,variable:e.target.value})}/>
      <Input dir="ltr" label={w('expression')} hint="automation.expressionHint" value={s.expression} required maxLength={4000}
        onChange={e=>change({...s,expression:e.target.value})}/>
    </>;
    case 'variable':return <>
      <Input label={w('variableName')} {...variable} value={s.name} onChange={e=>change({...s,name:e.target.value})}/>
      <Input label={w('value')} hint="automation.dataHint" value={s.value} maxLength={4000} onChange={e=>change({...s,value:e.target.value})}/>
    </>;
    case 'lookupTable':return <>
      <Input label={w('variableName')} {...variable} value={s.name} onChange={e=>change({...s,name:e.target.value})}/>
      <MappedFields fields={s.entries} env={env} config limit={100} change={fields=>change({...s,entries:stringMap(fields)})}/>
    </>;
    case 'reFetch':return <small>{w('reFetchHint')}</small>;
    case 'property':return <>
      <div className="automation-grid">
        <Choice message="propertyTarget" values={['issue','project','actor','assignee','reporter','initiator']} value={s.target??'issue'}
          text={target=>w(target==='issue'?'currentIssue':target)} change={target=>change({...s,target:target==='issue'?undefined:target})}/>
        <Input dir="ltr" label={w('propertyKey')} value={s.key} required maxLength={255} onChange={e=>change({...s,key:e.target.value})}/>
      </div>
      <Field label={w('value')} hint="automation.propertyHint"><textarea dir="ltr" value={s.value} required maxLength={4000} rows={3}
        onChange={e=>change({...s,value:e.target.value})}/></Field>
    </>;
    case 'log':return <Field label={w('logMessage')} hint="automation.dataHint"><textarea value={s.message}
      required maxLength={4000} rows={2} onChange={e=>change({...s,message:e.target.value})}/></Field>;
    case 'delay':return <Input label={w('seconds')} type="number" min={1} max={604800} step={1} value={s.seconds||''} required
      onChange={e=>change({...s,seconds:Number(e.target.value)})}/>;
    case 'edit':case 'create':return <>
      {s.kind==='create'&&<Toggle label={w('subtask')} checked={s.subtask} change={subtask=>change({...s,subtask})}/>}
      <MappedFields fields={s.fields} change={fields=>change({...s,fields})} env={env}/></>;
    case 'comment':return <>
      <Field label={w('body')} hint="automation.dataHint"><textarea required maxLength={4000} rows={2}
        value={s.body} onChange={e=>change({...s,body:e.target.value})}/></Field>
      <CommentAudience env={env} value={s.visibility} change={visibility=>change({...s,visibility})}/>
    </>;
    case 'transition':return <StatusField message="status" env={env} value={s.statusId} change={statusId=>change({...s,statusId})}/>;
    case 'pluginAction':return <>
      <AppModulePicker value={s} modules={env.pluginActions??[]} change={module=>change({...s,...module})}/>
      <AppModuleConfig config={s.config} change={config=>change({...s,config})}/>
      {env.morePluginActions}</>;
    case 'assign':return <>
      <Choice message="mode" values={['fixed','roundRobin','balanced']} value={s.mode} change={mode=>change({...s,mode,users:mode==='fixed'?s.users.slice(0,1):s.users})}/>
      {s.mode==='fixed'?<IdField message="user" options={env.people} value={s.users[0]??''} change={id=>change({...s,users:id?[id]:[]})}/>:
        <fieldset><legend>{w('candidates')}</legend><div className="automation-checks">
          {[...env.people,...s.users.filter(id=>!env.people.some(p=>p.id===id)).map(id=>({id,name:id}))].map(person=>
            <Toggle key={person.id} label={person.name} checked={s.users.includes(person.id)} change={on=>change({...s,users:on?[...s.users,person.id]:s.users.filter(id=>id!==person.id)})}/>)}</div></fieldset>}
      {env.more}</>;
    case 'extension': {
      if (s.name===agentAssignAction) return <AutomationAgentFields projectId={env.ruleProjectId} config={s.config}
        change={config=>change({...s,config})}/>;
      if (isFormAction(s.name) && env.ruleProjectId) return <FormActionFields key={s.name} action={s.name} projectId={env.ruleProjectId}
        config={s.config} change={config=>change({...s,config})}/>;
      return s.name===chatSendAction ? <ChatSendFields projectId={env.ruleProjectId} config={s.config}
      change={config=>change({...s,config})}/> : isActionName(s.name)?<ActionFields name={s.name} env={env} config={s.config}
      change={config=>change({...s,config})}/>:<>
      <Input dir="ltr" label={w('extensionKey')} required value={s.name} onChange={e=>change({...s,name:e.target.value})}/>
      <MappedFields fields={s.config} change={fields=>change({...s,config:stringMap(fields)})} config env={env}/></>;
    }
  }
}

export function Steps({steps,change,env}:{steps:AutomationStep[];change:(v:AutomationStep[])=>void;env:EditorOptions}) {
  const {number,t}=useText();
  const w=useWords();
  const groups=[
    {label:w('actionGroupIssue'),kinds:['comment','edit','assign','transition','create',...actionGroups.actionGroupIssue,...(env.ruleProjectId?formAutomationActions:[])]},
    {label:w('actionGroupFlow'),kinds:['condition','if','branch','forEach','delay']},
    {label:w('actionGroupData'),kinds:['lookupIssues','variable','lookupTable','property','reFetch','log']},
    {label:w('actionGroupProject'),kinds:actionGroups.actionGroupProject},
    {label:w('actionGroupServices'),kinds:[...actionGroups.actionGroupServices,chatSendAction,agentAssignAction,'extension',
      ...(env.pluginActions?.length || steps.some(step=>step.kind==='pluginAction') ? ['pluginAction' as const] : [])]},
  ] as const satisfies readonly {label:string;kinds:readonly EditorKind[]}[];
  const kinds:readonly EditorKind[]=groups.flatMap(group=>[...group.kinds]);
  const describe=(kind:EditorKind)=>kind===agentAssignAction?w('agentAction'):kind===chatSendAction?t('chat.automationAction'):w(kind);
  // Parent references are indices in the saved document. Keep the remaining subtrees intact.
  function remove(index:number) {
    const indices=new Map<number,number>();
    const result:AutomationStep[]=[];
    steps.forEach((s,i)=>{
      if(i===index || s.parent!==undefined&&!indices.has(s.parent)) return;
      indices.set(i,result.length);
      result.push({...s,parent:s.parent===undefined?undefined:indices.get(s.parent)});
    });
    change(result);
  }
  return <section className="automation-sequence"><h3>{w('steps')}</h3>
    {steps.map((s,i)=>{
      const title=w('step',{n:number(i+1)});
      const parents=steps.slice(0,i).flatMap((item,index)=>item.kind==='if'||item.kind==='branch'||item.kind==='forEach'?[index]:[]);
      const hasChildren=steps.some(step=>step.parent===i);
      const update=(v:AutomationStep)=>change(steps.map((old,n)=>n===i?v:old));
      const editorKind=s.kind==='extension'&&(s.name===chatSendAction||s.name===agentAssignAction||isActionName(s.name)||isFormAction(s.name))?s.name:s.kind;
      return <fieldset key={i} className="automation-block" data-child={s.parent!==undefined||undefined}><legend>{title}</legend>
        <div className="automation-step-type"><Field label={w('kind')}><select value={editorKind} onChange={e=>{
            const kind=kinds.find(candidate=>candidate===e.currentTarget.value);
            if(!kind)return;
            const step:AutomationStep=isFormAction(kind) ? {kind:'extension',name:kind,config:kind==='forms.status'?{status:'submitted',templateId:''}:{}} :
              kind===agentAssignAction?{kind:'extension',name:agentAssignAction,config:{agentId:'',prompt:''}}:
              kind===chatSendAction?{kind:'extension',name:chatSendAction,config:{}}:
              isActionName(kind)?{kind:'extension',name:kind,config:actionDefaults(kind)}:initialStep(kind);
            update({...step,parent:s.parent,lane:s.lane});
          }}>
            {hasChildren?<option value={editorKind}>{describe(editorKind)}</option>:groups.map(group=>
              <optgroup key={group.label} label={group.label}>{group.kinds.map(kind=><option key={kind} value={kind}>{describe(kind)}</option>)}</optgroup>)}
          </select></Field>
          <button className="icon-btn" type="button" disabled={hasChildren} aria-label={w('removeStep',{n:number(i+1)})} onClick={()=>remove(i)}><Icon name="close"/></button></div>
        {!!parents.length&&<div className="automation-grid"><Field label={w('stepPosition')}><select value={s.parent??''}
          onChange={e=>update({...s,parent:e.target.value===''?undefined:Number(e.target.value),lane:undefined})}><option value="">{w('root')}</option>
          {parents.map(p=><option key={p} value={p}>{w('joined',{label:w('step',{n:number(p+1)}),kind:w(steps[p]!.kind)})}</option>)}</select></Field>
          {s.parent!==undefined&&steps[s.parent]?.kind==='if'&&<Choice message="lane" values={['then','else']} value={s.lane??'then'} change={lane=>update({...s,lane})}/>}</div>}
        <StepFields s={s} change={update} env={env}/>
      </fieldset>;
    })}
    <button type="button" className="btn" disabled={steps.length>=64} onClick={()=>change([...steps,initialStep('comment')])}><Icon name="plus"/>{w('addStep')}</button>
  </section>;
}
