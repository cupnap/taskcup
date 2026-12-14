import {useRef,useState} from 'react';
import {formReferenceKindSchema,type FormField,type FormReferenceKind,type FormTemplateInput} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field,Notice} from '../../ui/components';
import {usePages} from '../../ui/hooks';
import {useDelayed} from '../issues/api';
import {formsPath} from './paths';
import './reference-options.css';

type Choice=FormField['options'][number];

export function isFormReferenceKind(kind:FormField['kind']):kind is FormReferenceKind {
  return formReferenceKindSchema.options.some(option=>option===kind);
}

export function formFieldAvailable(kind:FormField['kind'],access:FormTemplateInput['access']) {
  if (kind==='user'||kind==='multiuser') return access==='limited';
  return !isFormReferenceKind(kind)||access!=='public';
}

export function ReferenceOptions({projectId,typeId,kind,selected,change}:{
  projectId:string;typeId:string;kind:FormReferenceKind;selected:Choice[];change:(choices:Choice[])=>void;
}) {
  const {t}=useText();
  const input=useRef<HTMLInputElement>(null);
  const [search,setSearch]=useState({text:'',version:0});
  const query=useDelayed(search.text.trim());
  const pending=search.text.trim()!==query;
  const path=typeId&&query&&!pending?formsPath(projectId)+'/reference-options?'+new URLSearchParams({typeId,kind,q:query}):null;
  const results=usePages<Choice>(path,search.version);
  const matches=pending?[]:results.items;
  const selectedIds=new Set(selected.map(option=>option.value));
  const matchIds=new Set(matches.map(option=>option.value));
  const choices=[...matches,...selected.filter(option=>!matchIds.has(option.value))];

  return <fieldset className="forms-choices forms-reference-options">
    <legend>{t('forms.useOption')}</legend>
    <Field label={t('forms.searchReferences')} hint={kind==='parent'?'forms.referenceHint':'forms.referenceNameHint'}>
      <input ref={input} type="search" value={search.text} maxLength={120}
        onKeyDown={event=>{if (event.key==='Enter'&&!event.nativeEvent.isComposing) event.preventDefault();}}
        onChange={event=>{
          const text=event.currentTarget.value;
          setSearch(previous=>({text,version:previous.version+(text.trim()===previous.text.trim()?0:1)}));
        }}/>
    </Field>
    {choices.length>0&&<div className="forms-reference-results">
      {choices.map(option=><label key={option.value} className="forms-check">
        <input type="checkbox" checked={selectedIds.has(option.value)}
          disabled={selected.length>=300&&!selectedIds.has(option.value)}
          onChange={event=>{
            if (event.currentTarget.checked) change([...selected,option]);
            else {
              if (!matchIds.has(option.value)) input.current?.focus();
              change(selected.filter(item=>item.value!==option.value));
            }
          }}/><span>{option.label}</span>
      </label>)}
    </div>}
    {query&&!pending&&!results.error&&<p role="status" className="muted">
      {results.busy?t('workspace.loading'):results.loaded&&!matches.length?t('forms.noReferenceMatches'):null}
    </p>}
    {!pending&&<Notice error={results.error}/>}
    {!pending&&results.hasMore&&<button type="button" className="text-btn forms-self-start" disabled={results.busy} onClick={results.more}>
      {t('forms.findReferences')}
    </button>}
  </fieldset>;
}
