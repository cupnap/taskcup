import {useId} from 'react';
import {projectFunctionScopes} from '@taskcup/shared';
import {useText} from '../../i18n';
import {isProjectFunction} from './project-functions';
import './scope-fields.css';

type Selection<Scope extends string>={
  offered:readonly Scope[];selected:readonly Scope[];toggle:(scope:Scope,checked:boolean)=>void;disabled?:boolean;
};

export function ProjectFunctionFields<Scope extends string>({offered,selected,toggle,disabled=false,included=false,hint}:Selection<Scope>&{
  included?:boolean;hint?:string;
}) {
  const {t}=useText();
  const id=useId();
  const notes=[included?t('integrations.projectFunctionsIncluded'):undefined,hint].filter(note=>note!==undefined);
  return <fieldset className="scope-functions" aria-describedby={notes.length?id:undefined}>
    <legend>{t('integrations.projectFunctions')}</legend>
    {projectFunctionScopes.map(name=>{
      const scope=offered.find(item=>item===(name as string));
      return scope&&<label className="scope-check" key={scope}><input type="checkbox" checked={included||selected.includes(scope)}
        disabled={disabled||included} onChange={event=>toggle(scope,event.target.checked)}/>{t(`integrations.${name}`)}</label>;
    })}
    {notes.length>0&&<div className="scope-notes" id={id}>{notes.map(note=><p key={note}>{note}</p>)}</div>}
  </fieldset>;
}

export function ScopeFields<Scope extends string>({legend,className,label,hint,children,...selection}:Selection<Scope>&{
  legend:string;className:string;label:(scope:Scope)=>string;hint?:string;children?:React.ReactNode;
}) {
  const {offered,selected,toggle,disabled=false}=selection;
  const general=offered.filter(scope=>!isProjectFunction(scope));
  const admin=general.findIndex(scope=>scope==='project:admin');
  const split=admin<0?general.length:admin+1;
  const boxes=(scopes:Scope[])=>scopes.map(scope=><label className="scope-check" key={scope}><input type="checkbox"
    checked={selected.includes(scope)} disabled={disabled} onChange={event=>toggle(scope,event.target.checked)}/>{label(scope)}</label>);
  return <fieldset className={className}><legend>{legend}</legend>
    {boxes(general.slice(0,split))}
    {offered.some(isProjectFunction)&&<ProjectFunctionFields {...selection} hint={hint}
      included={admin>=0&&selected.includes(general[admin]!)}/>}
    {boxes(general.slice(split))}
    {children}
  </fieldset>;
}
