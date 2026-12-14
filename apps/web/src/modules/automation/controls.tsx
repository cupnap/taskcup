import type {ReactNode} from 'react';
import type {IssueOptions,PluginProcessCatalogEntry} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field,Input} from '../../ui/components';
import type messages from './messages';

export type Key = keyof typeof messages;
export function useWords() {
  const {t}=useText();
  return (key:Key,params?:Record<string,string>)=>t(`automation.${key}`,params);
}
export function Choice<T extends string>({message,value,values,change,text}:{
  message:Key;value:T;values:readonly T[];change:(value:T)=>void;text?:(value:T)=>string;
}) {
  const w=useWords();
  return <Field label={w(message)}><select value={value} onChange={event=>{
    const selected=values.find(v=>v===event.currentTarget.value);
    if(selected!==undefined) change(selected);
  }}>{values.map(v=><option key={v} value={v}>{text?text(v):w(v as Key)}</option>)}</select></Field>;
}
export function Toggle({label,checked,change,disabled,describedBy}:{
  label:string;checked:boolean;change:(v:boolean)=>void;disabled?:boolean;describedBy?:string;
}) {
  return <label className="automation-toggle"><input type="checkbox" checked={checked} disabled={disabled}
    aria-describedby={describedBy} onChange={e=>change(e.currentTarget.checked)}/>{label}</label>;
}
export type Option={id:string;name:string};
export type RegistryField={key:string;label?:string};
export type EditorOptions={fields?:RegistryField[];people:Option[];options?:IssueOptions;more?:ReactNode;project:boolean;projectId?:string;ruleProjectId?:string;directory:string;
  pluginActions?:PluginProcessCatalogEntry[];morePluginActions?:ReactNode};
export function IdField({message,value,change,options,optional=false,emptyLabel}:{message:Key;value:string;change:(v:string)=>void;
  options:Option[];optional?:boolean;emptyLabel?:string}) {
  const w=useWords();
  return <Field label={w(message)}><select value={value} required={!optional} onChange={e=>change(e.currentTarget.value)}>
    <option value="">{emptyLabel??w(optional?'any':'choose')}</option>
    {value&&!options.some(o=>o.id===value)&&<option value={value}>{value}</option>}
    {options.map(o=><option key={o.id} value={o.id}>{o.name}</option>)}
  </select></Field>;
}
export function StatusField({message,value,change,env,optional}:{message:Key;value:string;change:(v:string)=>void;env:EditorOptions;optional?:boolean}) {
  const w=useWords();
  return env.project ? <IdField message={message} options={env.options?.statuses??[]} value={value} change={change} optional={optional}/>
    : <Input dir="ltr" label={w(message)} value={value} required={!optional} onChange={e=>change(e.currentTarget.value)}/>;
}
export const fieldNames = ['title','description','assigneeId','typeId','priorityId','statusId','dueDate','labels','extensions'] as const;
export function fieldKey(key:string):Key {
  if(key==='title') return 'titleField';
  const found=fieldNames.find(v=>v===key);
  return found&&found!=='title'?found:'custom';
}

export function useFieldChoices(fields?:RegistryField[]) {
  const {lookup}=useText();
  const w=useWords();
  const options=new Map<string,string>(fieldNames.map(name=>[name,w(fieldKey(name))]));
  for (const {key,label} of fields??[]) if (!options.has(key)) options.set(key,(label && lookup(label)) || key);
  return options;
}

export function FieldName({value,change,fields,disabled=[]}:{fields?:RegistryField[];value:string;change:(value:string)=>void;disabled?:string[]}) {
  const w=useWords();
  const choices=useFieldChoices(fields);
  const listed=choices.has(value);
  return <div><Field label={w('fieldName')}><select value={listed?value:'custom'} onChange={e=>change(e.target.value==='custom'?'':e.target.value)}>
    {[...choices].map(([key,label])=><option value={key} key={key} disabled={disabled.includes(key)}>{label}</option>)}
    <option value="custom">{w('custom')}</option>
  </select></Field>
  {!listed&&<Input dir="ltr" label={w('key')} required maxLength={100} value={value} onChange={e=>change(e.target.value)}/>}</div>;
}
