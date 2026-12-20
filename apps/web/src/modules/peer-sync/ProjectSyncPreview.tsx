import {useId,useState} from 'react';
import {maxProjectKeyLength,projectKeyInputPattern,projectSyncPreviewRequest,projectSyncRemap,projectSyncStart,type ProjectSyncMapping,type ProjectSyncPreview,type ProjectSyncStatus} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {Field,Input,Notice} from '../../ui/components';
import {useTask} from '../../ui/hooks';
import {chosenColumns,ProjectSyncColumns,sameColumns} from './ProjectSyncColumns';
import {ProjectSyncFields} from './ProjectSyncFields';
import {ProjectSyncProgress,ProjectSyncReport} from './ProjectSyncProgress';

const counts={issues:'workspace.group.issues',comments:'import.entity.comments',attachments:'issues.attachments',
  worklogs:'import.entity.worklogs',people:'teams.people',fields:'customfields.fields',versions:'boards.versions.title',
  components:'components.title',sprints:'projects.feature.sprints',history:'issues.activity.history'} as const;
// What the preview of a source that limits requests may have left uncounted.
const uncounted={details:['comments','attachments','worklogs','people'],issues:['issues','comments','attachments','worklogs','people']};
const categories={statuses:'workflow.statuses',types:'issue-config.types',priorities:'issue-config.priorities',people:'teams.people'} as const;
type Category=keyof typeof categories;
const categoryKeys=Object.keys(categories) as Category[];

function initialMapping(preview:ProjectSyncPreview):ProjectSyncMapping {
  const suggested=(category:Category)=>Object.fromEntries(preview.options[category]
    .flatMap(option=>option.suggested?[[option.id,option.suggested]]:[]));
  return {statuses:suggested('statuses'),types:suggested('types'),priorities:suggested('priorities'),people:suggested('people'),
    ...preview.fields&&{fields:Object.fromEntries(preview.fields.filter(f=>f.suggested).map(f=>[f.id,f.suggested!]))}};
}

// Choices made by hand outlive a new preview as long as the source still offers the value.
function carryMapping(previous:ProjectSyncPreview,mapping:ProjectSyncMapping,next:ProjectSyncPreview):ProjectSyncMapping {
  const suggested=initialMapping(previous),result=initialMapping(next);
  const carry=(group:Category|'fields',ids:string[])=>{
    const values=result[group];
    if (!values) return;
    for (const id of ids) {
      const value=mapping[group]?.[id];
      if (value===suggested[group]?.[id]) continue;
      if (value) values[id]=value;
      else delete values[id];
    }
  };
  for (const category of categoryKeys) carry(category,next.options[category].map(option=>option.id));
  carry('fields',(next.fields??[]).map(field=>field.id));
  return result;
}

export function ProjectSyncPreviewForm({preview:opened,path,changed}:{
  preview:ProjectSyncPreview;path:string;changed:(status:ProjectSyncStatus)=>void;
}) {
  const {t,number}=useText();
  const task=useTask();
  const reading=useTask();
  const [preview,setPreview]=useState(opened);
  const [targetKey,setTargetKey]=useState(preview.project.key);
  const keyErrorId=useId();
  const creating=!preview.mappingRevision && !preview.reconnect;
  const occupied=creating && ((preview.keyOccupied && targetKey===preview.project.key) || task.error==='PROJECT_KEY_OCCUPIED');
  const unfinished:readonly string[]=preview.partial?uncounted[preview.partial]:[];
  const [confirmed,setConfirmed]=useState(false);
  const needsConfirmation=preview.accessConfirmationRequired===true && !preview.mappingRevision;
  const issuesUnknown=preview.problems.some(problem=>problem.reason==='unknown-access');
  const [mapping,setMapping]=useState(()=>initialMapping(preview));
  const [columns,setColumns]=useState(()=>chosenColumns(opened.columns));
  const chosen=chosenColumns(preview.columns),applied=sameColumns(columns,chosen);
  const columnHintId=useId();
  const readColumns=()=>void reading.run(async()=>{
    const next=await send<ProjectSyncPreview>(path+'/preview','POST',projectSyncPreviewRequest,{remoteProject:preview.project.id,columns});
    setMapping(current=>carryMapping(preview,current,next));
    setColumns(chosenColumns(next.columns));
    setPreview(next);
  });
  function mapColumn(id:string,value:string) {
    setColumns(current=>{
      const values={...current,[id]:value};
      if (!value) delete values[id];
      return values;
    });
  }
  function mapValue(category:Category|'fields',id:string,value:string) {
    setMapping(current=>{
      const values={...current[category],[id]:value};
      if (!value) delete values[id];
      return {...current,[category]:values};
    });
  }
  const missing=categoryKeys.some(k=>preview.options[k].some(row=>row.requiresMapping && !mapping[k][row.id]));
  const blocked=occupied||task.busy||reading.busy||!applied||missing||needsConfirmation&&!confirmed;
  if (task.busy && !preview.mappingRevision) return <ProjectSyncProgress starting/>;
  return <form className="project-sync-content" onSubmit={event=>{
    event.preventDefault();
    if (blocked) return;
    const external=preview.options.people.filter(person=>person.suggested && !mapping.people[person.id]).map(person=>person.id);
    const body={remoteProject:preview.project.id,mapping:{...mapping,...Object.keys(chosen).length&&{columns:chosen},...external.length&&{externalPeople:external}}};
    void task.run(async()=>changed(preview.mappingRevision?await send<ProjectSyncStatus>(path+'/mapping','POST',projectSyncRemap,
      {...body,revision:preview.mappingRevision}):await send<ProjectSyncStatus>(path+'/start','POST',projectSyncStart,
        {...body,...creating&&{targetKey},...preview.partial!=='issues'&&{snapshotTotal:preview.counts.issues},...needsConfirmation&&{confirmUnrestricted:true}})));
  }}>
    <div>
      <h3>{t('admin-settings.preview')}</h3>
      {creating&&<p className="muted">{t('peer-sync.previewHelp')}</p>}
    </div>
    <dl className="project-sync-counts">
      {(Object.keys(counts) as (keyof typeof counts)[]).filter(key=>preview.counts[key]!==undefined).map(key=><div key={key}>
        <dt>{t(counts[key])}</dt><dd>{unfinished.includes(key)?t('dashboard.cappedCount',{count:number(preview.counts[key]!)}):number(preview.counts[key]!)}</dd>
      </div>)}
    </dl>
    {creating&&<div>
      <Input label={t('peer-sync.targetKey')} dir="ltr" className="key-input" name="targetKey" required
        pattern={projectKeyInputPattern} maxLength={maxProjectKeyLength} value={targetKey}
        aria-invalid={occupied} aria-errormessage={occupied?keyErrorId:undefined}
        onChange={event=>{setTargetKey(event.target.value.toUpperCase());task.clear();}}/>
      {occupied&&<p id={keyErrorId} role="alert" className="notice error">{t('peer-sync.occupied',{key:targetKey})}</p>}
    </div>}
    <ProjectSyncReport problems={preview.problems}/>
    {needsConfirmation&&<div className="project-sync-access-confirmation">
      {preview.accessUnmarked&&<p className="notice">{t('peer-sync.accessUnmarked')}</p>}
      {!preview.accessUnmarked&&!issuesUnknown&&<p className="notice">{t('peer-sync.unknownAccess')}</p>}
      <label className="peer-sync-toggle"><input type="checkbox" checked={confirmed} onChange={event=>setConfirmed(event.target.checked)}/>
        {t(preview.accessUnmarked&&!issuesUnknown?'peer-sync.acceptUnmarked':'peer-sync.confirmUnrestricted')}
      </label>
    </div>}
    {!!preview.columns?.length&&<ProjectSyncColumns columns={preview.columns} values={columns} change={mapColumn} applied={applied}
      apply={readColumns} busy={reading.busy} error={reading.error} hintId={columnHintId}/>}
    <div className="project-sync-mappings">
      {categoryKeys.filter(category=>preview.options[category].length).map(category=><MappingGroup key={category}
        category={category} preview={preview} values={mapping[category]} change={(id,value)=>mapValue(category,id,value)}/>)}

    </div>
    {!!preview.fields?.length&&<ProjectSyncFields rows={preview.fields} targets={preview.fieldTargets??[]} values={mapping.fields??{}}
      change={(id,value)=>mapValue('fields',id,value)}/>}
    <p>{t('peer-sync.inboundRule')}</p>
    {!occupied&&<Notice error={task.error}/>}
    <div className="issue-actions issue-actions-end">
      <button className="btn primary" type="submit" disabled={blocked} aria-describedby={applied?undefined:columnHintId}>{t(preview.mappingRevision?'import.saveMapping':'peer-sync.startPass')}</button>
    </div>
  </form>;
}

function MappingGroup({category,preview,values,change}:{category:Category;preview:ProjectSyncPreview;
  values:Record<string,string>;change:(id:string,value:string)=>void}) {
  const {t}=useText();
  const [open,setOpen]=useState(false);
  const [page,setPage]=useState(0);
  const [query,setQuery]=useState('');
  const options=preview.options[category],size=16;
  const filtered=options.filter(value=>(value.name+' '+value.id).toLocaleLowerCase().includes(query.toLocaleLowerCase()));
  return <details onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary>{t(categories[category])}</summary>
    {open&&<div className="project-sync-content">
      {options.length>size&&<Input label={t('keyboard.searchWork')} type="search" value={query} onChange={event=>{
        setQuery(event.target.value);
        setPage(0);
      }}/>}
      <div className="project-sync-choice-grid">
        {filtered.slice(page*size,(page+1)*size).map(option=><MappingTarget key={option.id} label={option.name} required={option.requiresMapping}
          createMissing={Boolean(preview.createClassifications && (category==='statuses'||category==='types'))} category={category} items={preview.targets[category]} value={Object.hasOwn(values,option.id)?values[option.id]??'':''}
          change={value=>change(option.id,value)}/>)}
      </div>
      {filtered.length>size&&<div className="button-row">
        <button type="button" className="btn" disabled={!page} onClick={()=>setPage(value=>value-1)}>{t('worklog.previousPage')}</button>
        <button type="button" className="btn" disabled={(page+1)*size>=filtered.length}
          onClick={()=>setPage(value=>value+1)}>{t('worklog.nextPage')}</button>
      </div>}
    </div>}
  </details>;
}

function MappingTarget({label,category,items,value,change,createMissing,required}:{required?:boolean;label:string;createMissing:boolean;category:Category;
  items:{id:string;name:string}[];value:string;change:(id:string)=>void}) {
  const {t}=useText();
  const [query,setQuery]=useState('');
  const [size,setSize]=useState(40);
  const matches=items.filter(item=>(item.name+' '+item.id).toLocaleLowerCase().includes(query.toLocaleLowerCase()));
  const visible=matches.slice(0,size);
  const current=items.find(item=>item.id===value);
  if (current&&!visible.some(item=>item.id===value)) visible.unshift(current);
  return <div role="group" aria-label={label} className="project-sync-target">
    {items.length>40&&<Input label={t('admin-settings.searchConfiguration')} type="search" value={query}
      onChange={event=>{setQuery(event.target.value);setSize(40);}}/>}
    <Field label={label}>
      <select value={value} onChange={event=>change(event.target.value)}>
        <option value="">{t(required?'bulk.selectFieldValue':category==='people'?'peer-sync.externalPerson':createMissing?'peer-sync.createMissing':'issue-config.default')}</option>
        {visible.map(target=><option key={target.id} value={target.id}>{target.name}</option>)}
      </select>
    </Field>
    {matches.length>size&&<button type="button" className="text-btn" onClick={()=>setSize(n=>n+40)}>{t('workspace.more')}</button>}
  </div>;
}
