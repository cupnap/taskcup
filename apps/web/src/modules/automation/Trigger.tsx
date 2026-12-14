import {useId,useState,type ReactNode} from 'react';
import {automationEventNames,formAutomationTriggers,type AutomationInput} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Input} from '../../ui/components';
import {usePages} from '../../ui/hooks';
import {More} from '../issues/common';
import {Choice,IdField,useFieldChoices,StatusField,Toggle,useWords,type EditorOptions,type Option} from './controls';

import {FormTriggerTemplates} from './FormFields';

type Trigger=AutomationInput['trigger'];
type EventName=(typeof automationEventNames)[number];
const eventGroups=[
  {label:'eventIssues',prefix:'issue.'},{label:'eventWorklog',prefix:'worklog.'},
  {label:'eventSprints',prefix:'sprint.'},{label:'eventVersions',prefix:'releases.'},
  {label:'eventProjects',prefix:'project.'},{label:'eventDevelopment',prefix:'devops.'},{label:'eventOther',prefix:''},
] as const;
const eventPanels=eventGroups.map(group=>({...group,events:automationEventNames.filter(name=>!formAutomationTriggers.some(form=>form===name) && (group.prefix?name.startsWith(group.prefix):
  !eventGroups.some(candidate=>candidate.prefix&&name.startsWith(candidate.prefix))))}));
const sprintEvents=(events:readonly EventName[])=>events.some(event=>event.startsWith('sprint.'));
const versionEvents=(events:readonly EventName[])=>events.some(event=>event.startsWith('releases.version.'));
const commentEvents=new Set<EventName>(['issue.commented','issue.comment.edited','issue.comment.deleted']);

function changeType(kind:Trigger['kind']):Trigger {
  switch(kind) {
    case 'events':return {kind,events:['issue.created']};
    case 'manual':return {kind,inputs:[]};
    case 'scheduled':return {kind,cron:'0 9 * * 1-5',tql:''};
    case 'extension':return {kind,name:''};
    case 'webhook':return {kind,target:'none'};
  }
}
export function TriggerFields({value,change,env,webhookConfigured}:{value:Trigger;change:(t:Trigger)=>void;env:EditorOptions;
  webhookConfigured?:boolean}) {
  const w=useWords();
  const {lookup}=useText();
  const commentWarningId=useId();
  const fields=useFieldChoices(env.fields);
  const showBoards=value.kind==='events'&&sprintEvents(value.events);
  const boards=usePages<Option>(showBoards?(env.projectId?'/projects/'+env.projectId+'/boards':'/boards'):null);
  function changeEvent(current:Extract<Trigger,{kind:'events'}>,event:EventName,on:boolean) {
    const events=on?[...current.events,event]:current.events.filter(name=>name!==event);
    change({...current,events,formTemplateIds:events.includes('forms.submitted')?current.formTemplateIds:undefined,boardId:sprintEvents(events)?current.boardId:undefined,
      namePattern:sprintEvents(events)||versionEvents(events)?current.namePattern:undefined});
  }
  return <fieldset className="automation-block"><legend>{w('when')}</legend>
    <Choice message="trigger" value={value.kind} values={['events','manual','scheduled','webhook','extension']} change={kind=>change(changeType(kind))}/>
    {value.kind==='events'&&<>
      {env.ruleProjectId&&<fieldset className="automation-form-group">
        <legend>{w('formEvents')}</legend>
        <div className="automation-checks">{formAutomationTriggers.map(event=><Toggle key={event}
          label={w(event)} checked={value.events.includes(event)} change={on=>changeEvent(value,event,on)}/>)}</div>
        {value.events.includes('forms.submitted')&&<FormTriggerTemplates projectId={env.ruleProjectId}
          templateIds={value.formTemplateIds??[]} change={formTemplateIds=>change({...value,formTemplateIds})}/>}
      </fieldset>}
      <div className="automation-event-panels">{eventPanels.filter(panel=>panel.events.length>0).map(panel=><EventPanel
        key={panel.label} label={w(panel.label)} initiallyOpen={panel.label==='eventIssues'||panel.events.some(event=>value.events.includes(event))}>
        {panel.events.some(event=>commentEvents.has(event))&&<small id={commentWarningId}>{w('commentTriggerWarning')}</small>}
        <div className="automation-checks">{panel.events.map(event=><Toggle key={event}
          label={lookup('automation.'+event)??lookup('webhooks.event.'+event)??lookup(event)??event} checked={value.events.includes(event)}
          describedBy={commentEvents.has(event)?commentWarningId:undefined}
          change={on=>changeEvent(value,event,on)}/>)}</div>
      </EventPanel>)}</div>
      {showBoards&&<>
        <IdField message="board" options={boards.items} value={value.boardId??''} change={boardId=>change({...value,boardId:boardId||undefined})} optional/>
        {boards.hasMore&&<More more={boards.more} busy={boards.busy}/>}
      </>}
      {(showBoards||versionEvents(value.events))&&<Input dir="ltr" label={w('boardNamePattern')} hint="automation.patternHint" maxLength={256}
        value={value.namePattern??''} onChange={e=>change({...value,namePattern:e.target.value||undefined})}/>}
      {value.events.includes('issue.transitioned')&&<div className="automation-grid">
        <StatusField message="from" env={env} value={value.from??''} change={v=>change({...value,from:v||undefined})} optional/>
        <StatusField message="to" env={env} value={value.to??''} change={v=>change({...value,to:v||undefined})} optional/></div>}
      {value.events.includes('issue.field.changed')&&<fieldset><legend>{w('filterFields')}</legend>
        <div className="automation-checks">{[...fields].map(([f,label])=><Toggle key={f} label={label} checked={!!value.fields?.includes(f)}
          change={on=>change({...value,fields:on?[...(value.fields??[]),f]:value.fields?.filter(v=>v!==f)})}/>)}</div>
        <Input dir="ltr" label={w('custom')} value={(value.fields??[]).filter(v=>!fields.has(v)).join(',')}
          onChange={e=>change({...value,fields:[...(value.fields??[]).filter(v=>fields.has(v)),...e.target.value.split(',')]})}/>
      </fieldset>}
    </>}
    {value.kind==='scheduled'&&<>
      <Input dir="ltr" label={w('cron')} hint="automation.cronHint" required maxLength={100} value={value.cron} onChange={e=>change({...value,cron:e.target.value})}/>
      <Input dir="ltr" label={w('tql')} value={value.tql??''} onChange={e=>change({...value,tql:e.target.value})}/></>}
    {value.kind==='extension'&&<Input dir="ltr" label={w('extensionKey')} value={value.name} required onChange={e=>change({...value,name:e.target.value})}/>}
    {value.kind==='webhook'&&<>
      <Choice message="webhookTarget" values={['none','payload']} value={value.target}
        text={target=>w(target==='none'?'webhookNone':'webhookPayload')} change={target=>change({...value,target})}/>
      <small>{w(value.target==='payload'?'webhookPayloadHint':'webhookNoItemHint')}</small>
      <small>{w(webhookConfigured?'webhookConfigured':'webhookAfterSave')}</small>
    </>}
    {value.kind==='manual'&&<>
      {value.inputs.map((item,i)=>{
        const update=(patch:Partial<typeof item>)=>change({...value,inputs:value.inputs.map((old,n)=>n===i?{...old,...patch}:old)});
        return <div className="automation-subform" key={i}><div className="automation-grid">
          <Input label={w('inputLabel')} value={item.label} required maxLength={120} onChange={e=>update({label:e.target.value})}/>
          <Input dir="ltr" label={w('inputKey')} value={item.key} required pattern="[a-zA-Z][a-zA-Z0-9_]*" maxLength={40} onChange={e=>update({key:e.target.value})}/>
          <Choice message="inputType" values={['text','number','boolean']} value={item.type} change={type=>update({type})}/>
          <Toggle label={w('required')} checked={item.required} change={required=>update({required})}/>
        </div><button className="text-btn" type="button" onClick={()=>change({...value,inputs:value.inputs.filter((_,n)=>n!==i)})}>{w('deleteInput')}</button></div>;
      })}
      {!!value.inputs.length&&<small>{w('inputHint')}</small>}
      <button type="button" className="btn" disabled={value.inputs.length>=20}
        onClick={()=>change({...value,inputs:[...value.inputs,{key:'input'+(value.inputs.length+1),label:'',type:'text',required:true}]})}>{w('addInput')}</button>
    </>}
  </fieldset>;
}

function EventPanel({label,initiallyOpen,children}:{label:string;initiallyOpen:boolean;children:ReactNode}) {
  const [open,setOpen]=useState(initiallyOpen);
  return <details open={open} onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary>{label}</summary>{children}
  </details>;
}
