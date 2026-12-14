import {useState,type ReactNode} from 'react';
import type {Page} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field,Input,Notice} from '../../ui/components';
import {usePages,useResource} from '../../ui/hooks';
import {Icon} from '../../ui/icon';

export const lines=(text:string)=>[...new Set(text.split(/[\n,]+/).map(item=>item.trim()).filter(Boolean))];

export function Check({label,checked,change,disabled}:{label:string;checked:boolean;disabled?:boolean;change:(value:boolean)=>void}) {
  return <label className="policy-check"><input type="checkbox" disabled={disabled} checked={checked}
    onChange={event=>change(event.currentTarget.checked)} />{label}</label>;
}
export function Group({title,children}:{title:string;children:ReactNode}) {
  return <fieldset className="policy-group"><legend>{title}</legend>{children}</fieldset>;
}

type Kind='projects'|'groups';
type Choice={id:string;name:string;key?:string};
const directory='/admin/policies/directory/';

export function useSelectedEntries(kind:Kind,ids:string[]) {
  const unique=[...new Set(ids)].sort();
  const path=(part:string[])=>part.length?directory+kind+'?'+new URLSearchParams({limit:'100',ids:part.join(',')}):null;
  const first=useResource<Page<Choice>>(path(unique.slice(0,100)));
  const second=useResource<Page<Choice>>(path(unique.slice(100,200)));
  const items=[...(first.data?.items??[]),...(second.data?.items??[])];
  return {items,error:first.error??second.error};
}

export function DirectoryOptions({kind='projects',label,value,change,blank,omit=[]}:{
  kind?:Kind;label:string;value:string;change:(id:string)=>void;blank:string;omit?:string[];
}) {
  const {t}=useText();
  const [query,setQuery]=useState('');
  const entries=usePages<Choice>(directory+kind+(query?'?'+new URLSearchParams({q:query}):''));
  const missing=value&&!entries.items.some(item=>item.id===value);
  const selected=useSelectedEntries(kind,missing?[value]:[]);
  const items=[...selected.items,...entries.items];
  return <div className="policy-picker">
    {(query||entries.hasMore||entries.items.length>10)&&<Input type="search" maxLength={120}
      label={t('permissions.pair',{first:t('permissions.search'),second:label})} value={query} onChange={event=>setQuery(event.currentTarget.value)}/>}
    <Field label={label}><select value={value} onChange={event=>change(event.currentTarget.value)}>
      <option value="">{blank}</option>
      {items.filter(item=>!omit.includes(item.id)).map(item=><option key={item.id} value={item.id}>
        {item.key?t('policies.projectOption',{code:item.key,name:item.name}):item.name}</option>)}
    </select></Field>
    {entries.loaded&&query&&!entries.items.length&&<p className="muted">{t('sso.noMatches')}</p>}
    {entries.hasMore&&<button className="text-btn" type="button" disabled={entries.busy} onClick={entries.more}>{t('workspace.more')}</button>}
    <Notice error={entries.error??selected.error}/>
  </div>;
}

export function ProjectSet({label,ids,change}:{label:string;ids:string[];change:(ids:string[])=>void}) {
  const {t}=useText();
  const selected=useSelectedEntries('projects',ids);
  return <div className="policy-picker">
    <DirectoryOptions label={label} value="" omit={ids} blank={t('policies.chooseProject')}
      change={id=>id&&change([...ids,id])}/>
    {ids.length>0&&<ul className="policy-chips">{ids.map(id=>{
      const item=selected.items.find(item=>item.id===id);
      const name=item?.name??t('policies.unavailable');
      return <li key={id}><button type="button" className="btn" aria-label={t('policies.removeProject',{name})}
        onClick={()=>change(ids.filter(item=>item!==id))}><Icon name="close"/>{name}</button></li>;
    })}</ul>}
    <Notice error={selected.error}/>
  </div>;
}
export function ListInput({label,hint,value,change}:{label:string;hint:'policies.ipHint'|'policies.domainsHint'|'policies.appsHint';value:string;change:(text:string)=>void}) {
  return <Field label={label} hint={hint}><textarea dir="ltr" value={value} rows={3} maxLength={52000}
    spellCheck={false} onChange={event=>change(event.currentTarget.value)}/></Field>;
}
export function Buttons({busy,invalid=false,cancel}:{busy:boolean;invalid?:boolean;cancel?:()=>void}) {
  const {t}=useText();
  return <div className="button-row"><button className="btn primary" disabled={busy||invalid}>
    {t(cancel?'policies.saveRule':'workspace.save')}</button>
    {cancel&&<button className="btn" type="button" disabled={busy} onClick={cancel}>{t('policies.cancel')}</button>}
  </div>;
}
export function RestrictedList({labels}:{labels:string[]}) {
  return <ul className="policy-chips">{labels.map(label=><li className="policy-chip" key={label}>{label}</li>)}</ul>;
}
