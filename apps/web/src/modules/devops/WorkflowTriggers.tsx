import { developmentSignalNames, devopsTransitionRulesSchema, type DevopsTransitionRules, type IssueOptions, type Project } from '@taskcup/shared';
import { useState, type FormEvent } from 'react';
import { useOutletContext } from 'react-router-dom';
import { command } from '../../client';
import { useText } from '../../i18n';
import { EmptyState, Field, Loading, Notice, Title } from '../../ui/components';
import { useResource, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import './triggers.css';

type Rule = DevopsTransitionRules['rules'][number];

export function WorkflowTriggers() {
  const {base,project} = useOutletContext<{base:string;project:Project}>();
  const endpoint = base+'/devops/workflow-triggers';
  const rules = useResource<DevopsTransitionRules>(endpoint);
  const statuses = useResource<IssueOptions>(base+'/workflow/issue-options');
  const {t} = useText();
  const error = rules.error ?? statuses.error;
  return <section className="devops-trigger-settings">
    <Title title={t('devops.workflowTitle')}/>
    <p className="muted">{t('devops.workflowHint')}</p>
    <Notice error={error}/>
    {!error && (!rules.data || !statuses.data) && <Loading/>}
    {rules.data && statuses.data && <TriggerForm key={project.id+'/'+rules.data.version} start={rules.data}
      statuses={statuses.data.statuses} endpoint={endpoint} reload={()=>{rules.refresh();statuses.refresh();}}/>}
  </section>;
}

function TriggerForm({start,statuses,endpoint,reload}: {
  start:DevopsTransitionRules;statuses:IssueOptions['statuses'];endpoint:string;reload:()=>void;
}) {
  const {t,number} = useText();
  const task = useTask();
  const [saved,setSaved] = useState(start);
  const [rows,setRows] = useState(start.rules);
  const [confirmed,setConfirmed] = useState(false);
  const dirty = JSON.stringify(rows)!==JSON.stringify(saved.rules);
  const valid = devopsTransitionRulesSchema.safeParse({version:saved.version,rules:rows}).success &&
    rows.every(row=>statuses.some(status=>status.id===row.fromStatusId) && statuses.some(status=>status.id===row.toStatusId));
  function update(index:number,patch:Partial<Rule>) {
    setConfirmed(false);
    setRows(current=>current.map((row,position)=>index===position?{...row,...patch}:row));
  }
  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!dirty || !valid) return;
    void task.run(async () => {
      const next = await command<DevopsTransitionRules>(endpoint,'PUT',{version:saved.version,rules:rows});
      setSaved(next);
      setRows(next.rules);
      setConfirmed(true);
    });
  }
  return <form onSubmit={submit} className="devops-trigger-form">
    {!rows.length && <EmptyState title={t('devops.noWorkflowRules')} icon="workflow" hint={t('devops.noWorkflowRulesHint')}/>}
    {rows.map((rule,index)=><fieldset className="devops-trigger-row" key={index} disabled={task.busy}>
      <legend>{t('devops.workflowRule',{number:number(index+1)})}</legend>
      <Field label={t('devops.workflowEvent')}>
        <select value={rule.event} onChange={event=>update(index,{event:event.target.value as Rule['event']})}>
          {developmentSignalNames.map(signal=><option key={signal} value={signal}>{t(signal)}</option>)}
        </select>
      </Field>
      <StatusSelect label={t('devops.workflowFrom')} value={rule.fromStatusId} statuses={statuses}
        change={fromStatusId=>update(index,{fromStatusId})}/>
      <StatusSelect label={t('devops.workflowTo')} value={rule.toStatusId} statuses={statuses}
        change={toStatusId=>update(index,{toStatusId})}/>
      <button type="button" className="btn" onClick={()=>{setConfirmed(false);setRows(rows.filter((_,i)=>i!==index));}}>
        {t('devops.removeWorkflowRule')}
      </button>
    </fieldset>)}
    <Notice error={task.error}/>
    {dirty && !valid && <p className="muted">{t('devops.invalidWorkflowRules')}</p>}
    {confirmed && <p role="status">{t('devops.savedWorkflowRules')}</p>}
    <div className="button-row">
      <button className="btn primary" type="submit" disabled={!dirty || !valid || task.busy}>{t('devops.saveWorkflowRules')}</button>
      <button className="btn" type="button" disabled={rows.length>=40 || task.busy || statuses.length<2} onClick={()=>{
        setConfirmed(false);
        setRows([...rows,{event:'devops.build.successful',fromStatusId:'',toStatusId:''}]);
      }}><Icon name="plus"/>{t('devops.addWorkflowRule')}</button>
      {task.error && <button className="btn" type="button" onClick={reload}>{t('devops.refresh')}</button>}
    </div>
  </form>;
}

function StatusSelect({label,value,statuses,change}: {
  label:string;value:string;statuses:IssueOptions['statuses'];change:(id:string)=>void;
}) {
  const {t} = useText();
  return <Field label={label}>
    <select value={statuses.some(status=>status.id===value)?value:''} onChange={event=>change(event.target.value)}>
      <option value="">{t('devops.chooseStatus')}</option>
      {statuses.map(status=><option key={status.id} value={status.id}>{status.name}</option>)}
    </select>
  </Field>;
}
