import {useState} from 'react';
import {automationManualSchema,type AutomationInput,type Issue} from '@taskcup/shared';
import {send} from '../../client';
import {useProjectEvents} from '../../realtime';
import {Field,Input,Notice} from '../../ui/components';
import {usePages,useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {issuePath} from '../issues/api';
import {IssueDialog,More} from '../issues/common';
import type {IssueWebExtensions} from '../issues/extensions';
import {useWords} from './controls';

type ManualRule={id:string;name:string;inputs:Extract<AutomationInput['trigger'],{kind:'manual'}>['inputs']};
function Manual({issue}:{issue:Issue}) {
  const w=useWords();
  const path=issuePath(issue.key)+'/automation/rules';
  const allowed=issue.actions.includes('automation.run');
  const [version,refresh]=useState(0);
  const list=usePages<ManualRule>(allowed?path:null,version);
  const [open,setOpen]=useState(false);
  const [selected,select]=useState('');
  const [values,setValues]=useState<Record<string,string>>({});
  const task=useTask();
  useProjectEvents(allowed?issue.projectId:undefined,event=>{if(event.type==='automation.rule.changed')refresh(v=>v+1);},()=>refresh(v=>v+1));
  if(!allowed||!list.items.length) return null;
  const rule=list.items.find(item=>item.id===selected);
  return <section className="automation-manual">
    <button className="btn" type="button" onClick={()=>{select(list.items[0]!.id);setOpen(true);setValues({});}}><Icon name="bolt"/>{w('run')}</button>
    <Notice success={task.success}/>
    {open&&rule&&<IssueDialog title={w('run')} close={()=>setOpen(false)}>
      <form className="automation-manual-form" onSubmit={e=>{
        e.preventDefault();void task.run(async()=>{
          const inputs=Object.fromEntries(rule.inputs.filter(item=>(values[item.key]??'')!=='').map(item=>{
            const value=values[item.key]!;
            return [item.key,item.type==='number'?Number(value):item.type==='boolean'?value==='true':value];
          }));
          await send(path+'/'+rule.id+'/run','POST',automationManualSchema,{inputs});setOpen(false);
        },'automation.submitted');
      }}>
        <Field label={w('rule')}><select data-initial-focus value={rule.id} onChange={e=>{select(e.target.value);setValues({});}}>
          {list.items.map(r=><option key={r.id} value={r.id}>{r.name}</option>)}</select></Field>
        {list.hasMore&&<More more={list.more} busy={list.busy}/>}
        {rule.inputs.map(item=>{
          const value=values[item.key]??'';
          const update=(v:string)=>setValues(prev=>({...prev,[item.key]:v}));
          return item.type==='boolean'?<Field key={item.key} label={item.label}><select value={value} required={item.required}
            onChange={e=>update(e.target.value)}><option value="">{w('choose')}</option><option value="true">{w('yes')}</option><option value="false">{w('no')}</option></select></Field>:
            <Input key={item.key} label={item.label} type={item.type==='number'?'number':'text'} step={item.type==='number'?'any':undefined}
              maxLength={4000} required={item.required} value={value} onChange={e=>update(e.target.value)}/>;
        })}
        <Notice error={task.error}/><div className="button-row"><button className="btn primary" disabled={task.busy}>{w('start')}</button>
          <button className="btn" type="button" onClick={()=>setOpen(false)}>{w('cancel')}</button></div>
      </form></IssueDialog>}
  </section>;
}
export default {detailFields:[{id:'automation.manual',Field:Manual}]} satisfies IssueWebExtensions;
