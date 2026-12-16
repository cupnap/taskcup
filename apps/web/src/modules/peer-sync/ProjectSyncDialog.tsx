import {useState} from 'react';
import {projectSyncSelection, type PeerSite, type ProjectSyncPreview, type ProjectSyncStatus} from '@taskcup/shared';
import {get,send} from '../../client';
import {useText} from '../../i18n';
import {Field,Loading,Notice} from '../../ui/components';
import {useResource,useTask} from '../../ui/hooks';
import {IssueDialog} from '../issues/common';
import {ProjectSyncPreviewForm} from './ProjectSyncPreview';
import {ProjectSyncProgress} from './ProjectSyncProgress';

type Choice=ProjectSyncPreview['project'];
type Choices={items:Choice[];next:string|null};
const polling={interval:3000,until:(status:ProjectSyncStatus|undefined)=>status?.pass?.state!=='running'};

function useChoices(path:string) {
  const first=useResource<Choices>(path);
  const [following,setFollowing]=useState<Choices>();
  const task=useTask();
  const next=following?following.next:first.data?.next;
  async function more() {
    if (!next||task.busy) return;
    await task.run(async()=>{
      const page=await get<Choices>(path+'?'+new URLSearchParams({cursor:next}));
      setFollowing(previous=>({items:[...(previous?.items??[]),...page.items],next:page.next}));
    });
  }
  return {items:[...(first.data?.items??[]),...(following?.items??[])],next,more,busy:task.busy,
    error:first.error??task.error,loaded:Boolean(first.data),retry:first.error?first.refresh:more};
}

export function ProjectSyncDialog({path,site,close,setup,initial}:{path:string;site:PeerSite;initial?:Choice;close:()=>void;setup:()=>void}) {
  const {t}=useText();
  const sources=useChoices(path+'/projects');
  const passes=useChoices(path+'/passes');
  const [selected,select]=useState(initial?.id??'');
  const existing=new Map(passes.items.map(project=>[project.id,project]));
  if (initial && !existing.has(initial.id)) existing.set(initial.id,initial);
  const sourcesById=new Map(sources.items.filter(item=>!existing.has(item.id)).map(project=>[project.id,project]));
  const empty=sources.loaded&&passes.loaded&&!sources.items.length&&!passes.items.length&&!sources.next&&!passes.next;
  const choices=(items:Iterable<Choice>)=>Array.from(items,project=>
    <option key={project.id} value={project.id}>{t('policies.projectOption',{code:project.key,name:project.name})}</option>);
  return <IssueDialog title={site.name} close={close} className="project-sync-dialog">
    <div className="project-sync-content">
      <Field label={t('peer-sync.sourceProject')}>
        <select data-initial-focus value={selected} onChange={event=>select(event.target.value)}>
          <option value="">{t('projects.chooseProject')}</option>
          {!!existing.size&&<optgroup label={t('peer-sync.localPasses')}>{choices(existing.values())}</optgroup>}
          {!!sourcesById.size&&<optgroup label={t('peer-sync.remoteProjectsList')}>{choices(sourcesById.values())}</optgroup>}
        </select>
      </Field>
      {!sources.loaded&&!sources.error&&<Loading/>}
      {sources.error==='PROJECT_SOURCE_AUTHORIZATION'&&<button className="btn" type="button" onClick={setup}>
        {t('peer-sync.authentication')}
      </button>}
      {([{list:passes,label:'peer-sync.localPasses'},{list:sources,label:'peer-sync.remoteProjectsList'}] as const).map(({list,label})=>
        list.error||list.next?<div key={label} className="button-row">
          <span>{t(label)}</span>
          <Notice error={list.error}/>
          <button type="button" className="btn" disabled={list.busy} onClick={list.error?list.retry:list.more}>
            {t(list.error?'workspace.retry':'workspace.more')}
          </button>
        </div>:null)}
      {!selected&&<p className="muted">{t(empty?'observability.noProjects':'peer-sync.previewHelp')}</p>}
      {selected&&<SelectedProject key={selected} path={path} remoteProject={selected} provider={site.provider}/>}
    </div>
  </IssueDialog>;
}

function SelectedProject({path,remoteProject,provider}:{path:string;remoteProject:string;provider:PeerSite['provider']}) {
  const {t}=useText();
  const [revision,setRevision]=useState(0);
  const [lastStatus,setLastStatus]=useState<ProjectSyncStatus>();
  const status=useResource<ProjectSyncStatus>(path+'/status?'+new URLSearchParams({remoteProject}),polling,revision);
  const [preview,setPreview]=useState<ProjectSyncPreview>();
  const task=useTask();
  function changed(result:ProjectSyncStatus) {
    setPreview(undefined);
    setLastStatus(result);
    setRevision(version=>version+1);
  }
  async function loadPreview() {
    await task.run(async()=>setPreview(await send<ProjectSyncPreview>(path+'/preview','POST',projectSyncSelection,{remoteProject})));
  }
  if (status.error) return <><Notice error={status.error}/>
    <button className="btn" type="button" onClick={status.refresh}>{t('workspace.retry')}</button></>;
  const result=status.data??lastStatus;
  if (!result) return <Loading/>;
  const reading=task.busy&&<p role="status" className="loading">{t('peer-sync.readingProject')}</p>;
  if (preview) return <ProjectSyncPreviewForm preview={preview} path={path} changed={changed}/>;
  if (result.pass) return <>
    <ProjectSyncProgress pass={result.pass} path={path} remoteProject={remoteProject} changed={changed} provider={provider}/>
    <Notice error={task.error}/>
    <button className="btn" type="button" disabled={task.busy} onClick={loadPreview}>{t('import.normalizedMapping')}</button>
    {reading}
  </>;
  return <>
    <p className="muted">{t('peer-sync.previewHelp')}</p>
    <Notice error={task.error}/>
    <button className="btn primary" type="button" disabled={task.busy} onClick={loadPreview}>{t('admin-settings.preview')}</button>
    {reading}
  </>;
}
