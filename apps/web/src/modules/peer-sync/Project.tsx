import {useEffect,useRef,useState,type FormEvent} from 'react';
import {useOutletContext} from 'react-router-dom';
import {
  peerSiteEditSchema,peerSiteInputSchema,supportsPeerPairs,type PeerSite,type PeerSiteOAuth,type Project,type ProjectSyncPasses,
} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {Badge,EmptyState,Field,Input,Loading,Notice} from '../../ui/components';
import {usePages,useResource,useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {issueFormText} from '../issues/api';
import {IssueDialog,More} from '../issues/common';
import {ProjectSyncSetup} from './ProjectSyncSetup';
import {ProjectSyncDialog} from './ProjectSyncDialog';
import {SiteRemoval} from './SiteRemoval';
import {SiteSyncDialog} from './SyncDialog';
import {siteForm,siteProviders} from './site-providers';

type Import=ProjectSyncPasses['items'][number];
type Overlay={kind:'add'}|{kind:'edit'|'remove'|'sync'|'projectSetup';site:PeerSite}|{kind:'projectSync';site:PeerSite;initial?:Import};
const polling={interval:3000,until:(page:ProjectSyncPasses|undefined)=>!page?.items.some(item=>item.state==='running')};

export function ConnectedSites() {
  const {base,project}=useOutletContext<{base:string;project:Project}>();
  if (!(project.readActions??project.actions).includes('peer-sync.manage')) return <Notice error="FORBIDDEN"/>;
  return <SiteDirectory key={project.id} path={base+'/peer-sites'} project={project}/>;
}

function SiteDirectory({path,project}:{path:string;project:Project}) {
  const {t}=useText();
  const [version,setVersion]=useState(0);
  const [overlay,setOverlay]=useState<Overlay>();
  const [syncSaved,setSyncSaved]=useState(false);
  function open(next:Overlay) {
    setSyncSaved(false);
    setOverlay(next);
  }
  const list=usePages<PeerSite>(path,version);
  const add=useRef<HTMLButtonElement>(null);
  const [restoreFocus,setRestoreFocus]=useState<Overlay>();
  const directory=useRef<HTMLElement>(null);
  const editable=!project.archived && project.actions.includes('peer-sync.manage');
  function close() {
    setRestoreFocus(overlay);
    setOverlay(undefined);
  }
  useEffect(()=>{
    if (!restoreFocus||!list.loaded||overlay) return;
    const site=restoreFocus.kind==='add'?null:restoreFocus.site.id;
    const action=restoreFocus.kind==='projectSetup'?'projectSync':restoreFocus.kind;
    const initial=restoreFocus.kind==='projectSync'&&restoreFocus.initial;
    const row=site&&initial&&directory.current?.querySelector<HTMLButtonElement>(
      '[data-site="'+CSS.escape(site)+'"] [data-import-id="'+CSS.escape(initial.id)+'"]',
    );
    const button=site&&directory.current?.querySelector<HTMLButtonElement>(
      '[data-site="'+CSS.escape(site)+'"] [data-site-action="'+action+'"]',
    );
    (row||button||add.current)?.focus();
    setRestoreFocus(undefined);
  },[restoreFocus,list.loaded,overlay]);
  function refresh() {
    setVersion(value=>value+1);
  }
  function saved() {
    close();
    refresh();
  }
  return <section ref={directory} className="peer-sites">
    <div className="page-heading">
      <h2>{t('peer-sync.title')}</h2>
      {editable&&<button ref={add} className="btn primary" type="button" onClick={()=>open({kind:'add'})}>
        <Icon name="plus"/>{t('peer-sync.add')}
      </button>}
    </div>
    <p className="muted">{t('peer-sync.description')}</p>
    {!list.loaded&&!list.error&&<Loading/>}
    <Notice error={list.error} success={syncSaved?'workspace.saved':undefined}/>
    {list.error&&<button className="btn" type="button" onClick={refresh}>{t('workspace.retry')}</button>}
    {list.loaded&&!list.items.length&&<EmptyState icon="globe" title={t('peer-sync.empty')} hint={t('peer-sync.emptyHelp')}/>}
    {list.items.length>0&&<ul className="panel peer-sites-list">
      {list.items.map(site=><SiteRow key={site.id} site={site} editable={editable} open={open}
        path={path+'/'+site.id+'/project-sync/passes'} active={overlay?.kind==='projectSync'&&overlay.site.id===site.id}/>)}
    </ul>}
    {list.hasMore&&<More busy={list.busy} more={list.more}/>}
    {editable&&overlay&&(overlay.kind==='projectSync'
      ? <ProjectSyncDialog path={path+'/'+overlay.site.id+'/project-sync'} site={overlay.site} close={close} initial={overlay.initial}
        setup={()=>setOverlay({kind:'projectSetup',site:overlay.site})}/>
      : overlay.kind==='projectSetup'
      ? <ProjectSyncSetup site={overlay.site} path={path+'/'+overlay.site.id+'/sync'} close={saved}
        ready={()=>{refresh();setOverlay({kind:'projectSync',site:overlay.site});}}/>
      : overlay.kind==='sync'
      ? <SiteSyncDialog site={overlay.site} path={path+'/'+overlay.site.id+'/sync'} projectId={project.id} close={saved} saved={()=>{setSyncSaved(true);saved();}}/>
      : overlay.kind==='remove'
      ? <SiteRemoval site={overlay.site} path={path+'/'+overlay.site.id} close={close} saved={saved}/>
      : <SiteEditor overlay={overlay} path={path} close={close} saved={saved}/>)}
  </section>;
}

function SiteRow({site,editable,open,path,active}:{
  site:PeerSite;editable:boolean;open:(overlay:Overlay)=>void;path:string;active:boolean;
}) {
  const {t}=useText();
  const passes=useResource<ProjectSyncPasses>(editable&&site.projectSync?path:null,active?undefined:polling);
  return <li data-site={site.id} className="peer-sites-row">
    <div className="peer-sites-description">
      <h3>{site.name}</h3>
      <div className="button-row">
        <Badge text={t(`peer-sync.${site.provider}`)}/>
        {!site.available&&<span className="muted">
          {t(site.enabled?'peer-sync.oauthUnavailable':'peer-sync.disabledStatus')}
        </span>}
      </div>
      <p className="muted">{site.baseUrl}</p>
      <Notice error={passes.error}/>
      {passes.error&&<button className="text-btn" type="button" onClick={passes.refresh}>{t('workspace.retry')}</button>}
      {passes.data&&<ImportRows path={path} active={active} page={passes.data} select={initial=>open({kind:'projectSync',site,initial})}/>}
    </div>
    {editable&&<div className="button-row">
      {(site.projectSync||site.available&&site.projectSyncSetup)&&<button className="btn" type="button" data-site-action="projectSync" onClick={()=>open({kind:site.projectSync?'projectSync':'projectSetup',site})}>
        {t(passes.data?.items.length?'peer-sync.projectImports':'peer-sync.importProject')}
      </button>}
      {supportsPeerPairs(site.provider)&&<button className="btn" type="button" data-site-action="sync" aria-label={t('peer-sync.syncNamed',{name:site.name})}
        onClick={()=>open({kind:'sync',site})}>{t('peer-sync.sync')}</button>}
      <button className="btn" type="button" data-site-action="edit" aria-label={t('peer-sync.editNamed',{name:site.name})}
        onClick={()=>open({kind:'edit',site})}>{t('issues.edit')}</button>
      <button className="text-btn danger" type="button" data-site-action="remove" aria-label={t('peer-sync.removeNamed',{name:site.name})}
        onClick={()=>open({kind:'remove',site})}>{t('issues.remove')}</button>
    </div>}
  </li>;
}

function ImportRows({path,page,select,active}:{path:string;active:boolean;page:ProjectSyncPasses;select:(item:Import)=>void}) {
  const {t,number}=useText();
  const next=useResource<ProjectSyncPasses>(page.next?path+'?'+new URLSearchParams({cursor:page.next}):null,active?undefined:polling);
  const states={paused:'peer-sync.importPaused',authorization:'peer-sync.authorization.required',
    disconnected:'peer-sync.importDisconnected',failed:'peer-sync.importFailed'} as const;
  function label(item:Import) {
    if (item.state!=='running') return t(states[item.state]);
    if (item.phase==='changes') return t('peer-sync.tracking');
    const count=number(item.scanned);
    return item.snapshotTotal===null || item.scanned>item.snapshotTotal?t('peer-sync.snapshotCount',{count}):
      t('peer-sync.snapshotProgress',{count,total:number(item.snapshotTotal)});
  }
  return <>
    {page.items.map(item=><button type="button" key={item.id} data-import-id={item.id} className="text-btn peer-import-status" onClick={()=>select(item)}>
      {t('peer-sync.importStatus',{key:item.key,status:label(item)})}
    </button>)}
    <Notice error={next.error}/>
    {next.error&&<button className="text-btn" type="button" onClick={next.refresh}>{t('workspace.retry')}</button>}
    {next.data&&<ImportRows path={path} active={active} page={next.data} select={select}/>}
  </>;
}

function SiteEditor({overlay,path,close,saved}:{overlay:Overlay;path:string;close:()=>void;saved:()=>void}) {
  const {t}=useText();
  const task=useTask();
  const current=overlay.kind==='add'?undefined:overlay.site;
  const [provider,setProvider]=useState<PeerSite['provider']>('jira-cloud');
  const fields=siteForm(provider);
  const oauthPeers=usePages<PeerSiteOAuth>(!current&&provider==='taskcup'?path+'/oauth-peers':null);
  const title=current?t('peer-sync.editNamed',{name:current.name}):t('peer-sync.add');
  function cancel() {
    if (!task.busy) close();
  }
  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (task.busy) return;
    const form=new FormData(event.currentTarget);
    const target=current?path+'/'+current.id:path;
    const name=issueFormText(form,'name');
    void task.run(async ()=>{
      if (current) await send(target,'PATCH',peerSiteEditSchema,{version:current.version,name,enabled:form.get('enabled')==='true'});
      else if (provider==='taskcup') await send(target,'POST',peerSiteInputSchema,{provider,name,oauthPeerId:issueFormText(form,'oauthPeerId')});
      else await send(target,'POST',peerSiteInputSchema,{provider,name,baseUrl:fields.fixedAddress?.baseUrl??issueFormText(form,'baseUrl')});
      saved();
    });
  }
  return <IssueDialog title={title} close={cancel}>
    <form className="peer-sites-form" onSubmit={submit}>
      <Input name="name" label={t('peer-sync.name')} defaultValue={current?.name} maxLength={120} data-initial-focus required/>
      {current?<Field label={t('peer-sync.state')}>
        <select name="enabled" defaultValue={String(current.enabled)}>
          <option value="true">{t('peer-sync.enabled')}</option><option value="false">{t('peer-sync.disabled')}</option>
        </select>
      </Field>:<>
        <Field label={t('peer-sync.provider')}>
          <select value={provider} onChange={event=>setProvider(event.target.value as PeerSite['provider'])}>
            {siteProviders.map(value=><option key={value} value={value}>{t(`peer-sync.${value}`)}</option>)}
          </select>
        </Field>
        {provider==='taskcup'?<>
          <Field label={t('peer-sync.oauthPeer')}>
            <select name="oauthPeerId" defaultValue="" required>
              <option value="" disabled>{t('peer-sync.choose')}</option>
              {oauthPeers.items.map(peer=><option key={peer.id} value={peer.id}>{peer.name}</option>)}
            </select>
          </Field>
          {!oauthPeers.loaded&&!oauthPeers.error&&<Loading/>}
          <Notice error={oauthPeers.error}/>
          {oauthPeers.loaded&&!oauthPeers.items.length&&<p className="muted">{t('peer-sync.oauthEmpty')}</p>}
          {oauthPeers.hasMore&&<More busy={oauthPeers.busy} more={oauthPeers.more}/>}
        </>:fields.address?<Input key={provider} name="baseUrl" type="url" label={t('peer-sync.address')} maxLength={1600} required
          hint={fields.address.hint} defaultValue={fields.address.defaultValue} placeholder={fields.address.placeholder}/>
          :fields.fixedAddress?.note&&<p className="muted">{t(fields.fixedAddress.note)}</p>}
      </>}
      <Notice error={task.error}/>
      <div className="issue-actions issue-actions-end">
        <button className="btn" type="button" disabled={task.busy} onClick={cancel}>{t('issues.cancel')}</button>
        {task.error==='PEER_SITE_STALE'
          ? <button className="btn primary" type="button" onClick={saved}>{t('peer-sync.reload')}</button>
          : <button className="btn primary" type="submit" disabled={task.busy}>
            {t('issues.save')}
          </button>}
      </div>
    </form>
  </IssueDialog>;
}
