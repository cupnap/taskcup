import type {ProjectSyncPreview} from '@taskcup/shared';
import {useText,type MessageKey} from '../../i18n';
import {Field,Notice} from '../../ui/components';

type Column=NonNullable<ProjectSyncPreview['columns']>[number];
export type ColumnChoice=Record<string,string>;
const roles:Record<Column['role'],MessageKey>={status:'import.field.status',priority:'import.field.priority',
  assignee:'import.field.assignee',dueDate:'import.field.dueDate'};

export const chosenColumns=(columns:ProjectSyncPreview['columns']):ColumnChoice=>
  Object.fromEntries(columns?.flatMap(column=>column.selected?[[column.id,column.selected]]:[])??[]);

export const sameColumns=(left:ColumnChoice,right:ColumnChoice)=>{
  const ids=Object.keys(left);
  return ids.length===Object.keys(right).length && ids.every(id=>left[id]===right[id]);
};

// Another choice changes the values to map, so the preview is read again on request and not while someone moves through a list.
export function ProjectSyncColumns({columns,values,change,applied,apply,busy,error,hintId}:{columns:Column[];values:ColumnChoice;
  change:(id:string,value:string)=>void;applied:boolean;apply:()=>void;busy:boolean;error?:string;hintId:string}) {
  const {t}=useText();
  const groups=[{subitem:false,label:'peer-sync.sourceColumns'},{subitem:true,label:'issue-ops.cloneSubtasks'}] as const;
  return <section className="project-sync-content">
    {groups.map(({subitem,label})=>{
      const rows=columns.filter(column=>column.subitem===subitem);
      return rows.length>0&&<fieldset className="peer-sync-fieldset" key={label} disabled={busy}>
        <legend>{t(label)}</legend>
        {!subitem&&<p className="muted">{t('peer-sync.sourceColumnsHelp')}</p>}
        <div className="project-sync-choice-grid">
          {rows.map(column=><ColumnSelect key={column.id} column={column} value={values[column.id]??''}
            change={value=>change(column.id,value)}/>)}
        </div>
      </fieldset>;
    })}
    <div className="button-row">
      <button className="btn" type="button" disabled={applied||busy} onClick={apply}>{t('peer-sync.applyColumns')}</button>
      <span id={hintId} role="status">{busy?t('peer-sync.readingProject'):applied?'':t('peer-sync.columnsPending')}</span>
    </div>
    <Notice error={error}/>
  </section>;
}

function ColumnSelect({column,value,change}:{column:Column;value:string;change:(value:string)=>void}) {
  const {t}=useText();
  const titles=new Map<string,number>();
  for (const {name} of column.options) titles.set(name,(titles.get(name)??0)+1);
  const automatic=column.options.find(option=>option.id===column.automatic)?.name??t('peer-sync.columnNotFound');
  return <Field label={t(roles[column.role])} hint={column.missing&&!value?'peer-sync.columnMissing':undefined}>
    <select value={value} onChange={event=>change(event.target.value)}>
      <option value="">{t('peer-sync.automaticColumn',{name:automatic})}</option>
      {column.options.map(({id,name})=><option key={id} value={id}>{titles.get(name)!>1?t('issue-ops.projectChoice',{name,key:id}):name}</option>)}
    </select>
  </Field>;
}
