import {useState} from 'react';
import type {ProjectSyncPreview} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field} from '../../ui/components';

type Row=NonNullable<ProjectSyncPreview['fields']>[number];
type Props={rows:Row[];targets:NonNullable<ProjectSyncPreview['fieldTargets']>;values:Record<string,string>;change:(id:string,value:string)=>void};
const actions={map:'peer-sync.reuseField',create:'peer-sync.createMissing',text:'peer-sync.keepText',skip:'import.skip',service:'peer-sync.builtIn'} as const;

export function ProjectSyncFields({rows,...props}:Props) {
  const {t,number}=useText();
  const used=rows.filter(f=>f.used>0),unused=rows.filter(f=>!f.used);
  return <section className="project-sync-content">
    <h3>{t('customfields.fields')}</h3>
    <FieldRows rows={used} {...props}/>
    {!!unused.length&&<details><summary>{t('boards.backlog.configuredEstimate',{label:t('peer-sync.emptyFields'),value:number(unused.length)})}</summary>
      <FieldRows rows={unused} {...props}/>
    </details>}
  </section>;
}
function FieldRows({rows,targets,values,change}:Props) {
  const {t,number}=useText();
  const [limit,setLimit]=useState(12);
  return <div className="project-sync-choice-grid">
    {rows.slice(0,limit).map(field=>{
      const choices=new Set(field.compatible),value=values[field.id]??'';
      return <div className="project-sync-target" key={field.id}>
        <Field label={field.name}>
          <select value={value} onChange={event=>change(field.id,event.target.value)} disabled={field.action==='service'||field.reason==='restricted'}>
            <option value="">{t(actions[field.action])}</option>
            {(field.action!=='skip'||value==='skip')&&<option value="skip">{t('import.skip')}</option>}
            {targets.filter(local=>choices.has(local.id)||local.id===field.suggested).map(local=><option key={local.id} value={local.id}>{local.name}</option>)}
          </select>
        </Field>
        <small className="muted project-sync-field-meta">
          <span>{field.id}</span>
          <span>{t('admin-settings.fieldIssueCount',{count:number(field.used)})}</span>
          {field.reason&&<span>{t(field.reason==='permission'?'peer-sync.mapPermission':field.reason==='unsupported'?'peer-sync.pluginField':'peer-sync.missingSource')}</span>}
        </small>
      </div>;
    })}
    {rows.length>limit&&<button type="button" className="text-btn" onClick={()=>setLimit(n=>n+24)}>{t('workspace.more')}</button>}
  </div>;
}
