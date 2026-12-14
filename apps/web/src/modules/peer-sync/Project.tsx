import {useRef,useState,type FormEvent,type MouseEvent} from 'react';
import {useOutletContext} from 'react-router-dom';
import {
  peerSiteEditSchema,peerSiteInputSchema,type PeerSite,type PeerSiteOAuth,type Project,
} from '@taskcup/shared';
import {command,send} from '../../client';
import {useText} from '../../i18n';
import {Badge,EmptyState,Field,Input,Loading,Notice} from '../../ui/components';
import {usePages,useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {issueFormText} from '../issues/api';
import {IssueDialog,More} from '../issues/common';
import {SiteSyncDialog} from './SyncDialog';

type Overlay={kind:'add'}|{kind:'edit'|'remove'|'sync';site:PeerSite};

export function ConnectedSites() {
  const {base,project}=useOutletContext<{base:string;project:Project}>();
  if (!(project.readActions??project.actions).includes('peer-sync.manage')) return <Notice error="FORBIDDEN"/>;
  return <SiteDirectory key={project.id} path={base+'/peer-sites'} project={project}/>;
}

function SiteDirectory({path,project}:{path:string;project:Project}) {
  const {t}=useText();
  const [version,setVersion]=useState(0);
  const [overlay,setOverlay]=useState<Overlay>();
  const list=usePages<PeerSite>(path,version);
  const add=useRef<HTMLButtonElement>(null);
  const opener=useRef<HTMLButtonElement|null>(null);
  const editable=!project.archived && project.actions.includes('peer-sync.manage');
  function open(event:MouseEvent<HTMLButtonElement>,change:Overlay) {
    opener.current=event.currentTarget;
    setOverlay(change);
  }
  function close() {
    setOverlay(undefined);
    requestAnimationFrame(()=>{
      if (opener.current?.isConnected) opener.current.focus();
      else add.current?.focus();
    });
  }
  function refresh() {
    setVersion(value=>value+1);
  }
  function saved() {
    close();
    refresh();
  }
  return <section className="peer-sites">
    <div className="page-heading">
      <h2>{t('peer-sync.title')}</h2>
      {editable&&<button ref={add} className="btn primary" type="button" onClick={event=>open(event,{kind:'add'})}>
        <Icon name="plus"/>{t('peer-sync.add')}
      </button>}
    </div>
    <p className="muted">{t('peer-sync.description')}</p>
    {!list.loaded&&!list.error&&<Loading/>}
    <Notice error={list.error}/>
    {list.error&&<button className="btn" type="button" onClick={refresh}>{t('workspace.retry')}</button>}
    {list.loaded&&!list.items.length&&<EmptyState icon="globe" title={t('peer-sync.empty')} hint={t('peer-sync.emptyHelp')}/>}
    {list.items.length>0&&<ul className="panel peer-sites-list">
      {list.items.map(site=><li key={site.id} className="peer-sites-row">
        <div className="peer-sites-description">
          <h3>{site.name}</h3>
          <div className="button-row">
            <Badge text={t(`peer-sync.${site.provider}`)}/>
            {!site.available&&<span className="muted">
              {t(site.enabled?'peer-sync.oauthUnavailable':'peer-sync.disabledStatus')}
            </span>}
          </div>
          <p className="muted">{site.baseUrl}</p>
        </div>
        {editable&&<div className="button-row">
          <button className="btn" type="button" aria-label={t('peer-sync.syncNamed',{name:site.name})}
            onClick={event=>open(event,{kind:'sync',site})}>{t('peer-sync.sync')}</button>
          <button className="btn" type="button" aria-label={t('peer-sync.editNamed',{name:site.name})}
            onClick={event=>open(event,{kind:'edit',site})}>{t('issues.edit')}</button>
          <button className="text-btn danger" type="button" aria-label={t('peer-sync.removeNamed',{name:site.name})}
            onClick={event=>open(event,{kind:'remove',site})}>{t('issues.remove')}</button>
        </div>}
      </li>)}
    </ul>}
    {list.hasMore&&<More busy={list.busy} more={list.more}/>}
    {editable&&overlay&&(overlay.kind==='sync'
      ? <SiteSyncDialog site={overlay.site} path={path+'/'+overlay.site.id+'/sync'} projectId={project.id} close={close}/>
      : <SiteEditor overlay={overlay} path={path} close={close} saved={saved}/>)}
  </section>;
}

function SiteEditor({overlay,path,close,saved}:{overlay:Overlay;path:string;close:()=>void;saved:()=>void}) {
  const {t}=useText();
  const task=useTask();
  const current=overlay.kind==='add'?undefined:overlay.site;
  const remove=overlay.kind==='remove';
  const [provider,setProvider]=useState<PeerSite['provider']>('jira-cloud');
  const oauthPeers=usePages<PeerSiteOAuth>(!current&&provider==='taskcup'?path+'/oauth-peers':null);
  const title=remove?t('peer-sync.removeNamed',{name:current!.name}):current?t('peer-sync.editNamed',{name:current.name}):t('peer-sync.add');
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
      if (remove) await command(target+'?version='+current!.version,'DELETE');
      else if (current) await send(target,'PATCH',peerSiteEditSchema,{version:current.version,name,enabled:form.get('enabled')==='true'});
      else if (provider==='taskcup') await send(target,'POST',peerSiteInputSchema,{provider,name,oauthPeerId:issueFormText(form,'oauthPeerId')});
      else await send(target,'POST',peerSiteInputSchema,{provider,name,baseUrl:issueFormText(form,'baseUrl')});
      saved();
    });
  }
  return <IssueDialog title={title} close={cancel}>
    <form className="peer-sites-form" onSubmit={submit}>
      {remove&&<p>{t('peer-sync.removePrompt',{name:current!.name})}</p>}
      {!remove&&<>
        <Input name="name" label={t('peer-sync.name')} defaultValue={current?.name} maxLength={120} data-initial-focus required/>
        {current?<Field label={t('peer-sync.state')}>
          <select name="enabled" defaultValue={String(current.enabled)}>
            <option value="true">{t('peer-sync.enabled')}</option><option value="false">{t('peer-sync.disabled')}</option>
          </select>
        </Field>:<>
          <Field label={t('peer-sync.provider')}>
            <select value={provider} onChange={event=>setProvider(event.target.value as PeerSite['provider'])}>
              <option value="jira-cloud">{t('peer-sync.jira-cloud')}</option>
              <option value="jira-data-center">{t('peer-sync.jira-data-center')}</option>
              <option value="taskcup">{t('peer-sync.taskcup')}</option>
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
          </>:<Input name="baseUrl" type="url" label={t('peer-sync.address')} hint="peer-sync.addressHelp" maxLength={1600} required/>}
        </>}
      </>}
      <Notice error={task.error}/>
      <div className="issue-actions issue-actions-end">
        <button className="btn" type="button" disabled={task.busy} onClick={cancel}>{t('issues.cancel')}</button>
        {task.error==='PEER_SITE_STALE'
          ? <button className="btn primary" type="button" onClick={saved}>{t('peer-sync.reload')}</button>
          : <button className={remove?'btn issue-delete-button':'btn primary'} type="submit" disabled={task.busy}>
            {t(remove?'issues.remove':'issues.save')}
          </button>}
      </div>
    </form>
  </IssueDialog>;
}
