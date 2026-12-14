import {useState,type FormEvent} from 'react';
import {Link} from 'react-router-dom';
import {
  peerSyncBindingInput,peerSyncConfigInput,type IssueOptions,type IssueSearchResult,type Page,type PeerSite,
  type PeerSyncBinding,type PeerSyncConfig,type PeerSyncConfigResult,type PeerSyncCredential,
} from '@taskcup/shared';
import {command,send} from '../../client';
import {useText} from '../../i18n';
import {Badge,Field,Input,Loading,Notice} from '../../ui/components';
import {usePages,useResource,useTask} from '../../ui/hooks';
import {issueFormText,issuePage,useIssueOptions} from '../issues/api';
import {IssueDialog,IssuePicker,More} from '../issues/common';
import {UserSelect} from '../projects/UserSelect';
import {FieldMappingEditor,readFieldMappings} from './FieldMappingEditor';

const authorizationPolling={
  interval:1500,
  until:(result:PeerSyncConfigResult|undefined)=>result?.configuration?.authorization!=='pending',
};
const bindingPolling={interval:3500,until:(page:Page<PeerSyncBinding>|undefined)=>!page?.items.length};

export function SiteSyncDialog({site,path,projectId,close}:{site:PeerSite;path:string;projectId:string;close:()=>void}) {
  const {t}=useText();
  const configuration=useResource<PeerSyncConfigResult>(path,authorizationPolling);
  const options=useIssueOptions(projectId);
  const loaded=configuration.data!==undefined && options.data!==undefined;
  const config=configuration.data?.configuration??null;
  const error=configuration.error??options.error;
  function refresh() {
    configuration.refresh();
    options.refresh();
  }
  return <IssueDialog title={t('peer-sync.syncNamed',{name:site.name})} close={close}>
    <div className="peer-sites-form">
      {!loaded&&!error&&<Loading/>}
      <Notice error={error}/>
      {error&&<button type="button" className="btn" onClick={refresh}>{t('workspace.retry')}</button>}
      {loaded&&<SyncConfiguration key={config?.version??0} config={config}
        options={options.data!} path={path} site={site} redirectUri={configuration.data?.redirectUri??null} refresh={configuration.refresh}/>}
      {config&&<SyncedIssues path={path+'/issues'} projectId={projectId} canAdd={config.enabled&&site.available}/>}
    </div>
  </IssueDialog>;
}

type Mapping={localId:string;remoteId:string};
type Keyed={id:string;name:string};
function readLinkMappings(form:FormData) {
  return issueFormText(form,'linkMappings').split('\n').map(line=>line.trim()).filter(Boolean).map(line=>{
    const match=/^([^=\s]+)\s*=\s*(<)?([^\s=]+)$/u.exec(line);
    return {localType:match?.[1],remoteType:match?.[3],inward:match?.[2]==='<'};
  });
}
function mapped(form:FormData,items:readonly Keyed[],prefix:string):Mapping[] {
  return items.flatMap(({id})=>{
    const remoteId=issueFormText(form,prefix+id);
    return remoteId?[{localId:id,remoteId}]:[];
  });
}

function MappingInputs({items,values,prefix}:{items:readonly Keyed[];values:readonly Mapping[];prefix:string}) {
  return <div className="peer-sync-mappings">
    {items.map(item=><Input label={item.name} name={prefix+item.id} key={item.id} maxLength={100}
      defaultValue={values.find(value=>value.localId===item.id)?.remoteId}/>)}
  </div>;
}

function SyncConfiguration({config,options,path,site,redirectUri,refresh}:{
  config:PeerSyncConfig|null;options:IssueOptions;path:string;site:PeerSite;redirectUri:string|null;refresh:()=>void;
}) {
  const {t}=useText();
  const task=useTask();
  const [account,setAccount]=useState(config?.actorId??'');
  const [enabled,setEnabled]=useState(config?.enabled??true);
  const [method,setMethod]=useState<PeerSyncCredential['kind']>(config?.authentication??'token');
  const [replace,setReplace]=useState(config===null);
  const credentialRequired=replace || config?.authentication!==method;
  function save(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data=new FormData(event.currentTarget);
    let credential:PeerSyncCredential|undefined;
    if (credentialRequired) {
      const value=(name:string)=>issueFormText(data,name);
      if (method==='token') credential={kind:method,token:value('token'),
        ...site.provider==='jira-cloud'&&{email:value('email'),cloudId:value('cloudId')||undefined}};
      if (method==='taskcup-oauth') credential={kind:method};
      if (method==='jira-oauth') credential={kind:method,clientId:value('clientId'),clientSecret:value('clientSecret')};
    }
    void task.run(async()=>{
      await send(path,'PUT',peerSyncConfigInput,{version:config?.version??0,
        actorId:issueFormText(data,'actorId')||null,enabled,
        syncComments:data.get('syncComments')==='on',syncAttachments:data.get('syncAttachments')==='on',
        syncWorklogs:data.get('syncWorklogs')==='on',
        statuses:mapped(data,options.statuses,'status-'),priorities:mapped(data,options.priorities,'priority-'),credential,
        creation:data.get('creationEnabled')==='on'?{
          project:issueFormText(data,'creationProject'),type:issueFormText(data,'creationType'),
          tql:issueFormText(data,'creationTql')||undefined,
        }:null,remoteProjects:[...new Set(issueFormText(data,'remoteProjects').split(/[\s,]+/u).filter(Boolean))],
        fieldMappings:readFieldMappings(data),linkMappings:readLinkMappings(data)});
      refresh();
    });
  }
  function authorize() {
    if (!config) return;
    void task.run(async()=>{
      const {url}=await command<{url:string}>(path+'/authorize','POST',{version:config.version});
      window.location.assign(url);
    });
  }
  return <form className="peer-sites-form peer-sync-config" onSubmit={save}>
    <p className="muted">{t('peer-sync.syncHelp')}</p>
    <UserSelect path={path+'/service-accounts'} name="actorId" label={t('peer-sync.actor')} value={account} onChange={setAccount}
      optional={enabled?undefined:t('peer-sync.noActor')} searchLabel={t('peer-sync.actorSearch')}/>
    <fieldset className="peer-sync-fieldset">
      <legend>{t('peer-sync.authentication')}</legend>
      <Field label={t('peer-sync.method')}>
        <select value={method} onChange={event=>setMethod(event.target.value as PeerSyncCredential['kind'])}>
          <option value="token">{t('peer-sync.token')}</option>
          <option value={site.provider==='taskcup'?'taskcup-oauth':'jira-oauth'}>{t('peer-sync.oauthMethod')}</option>
        </select>
      </Field>
      {credentialRequired&&method==='token'&&<>
        {site.provider==='jira-cloud'&&<>
          <Input type="email" name="email" label={t('peer-sync.cloudEmail')} maxLength={254} required/>
          <Input name="cloudId" label={t('peer-sync.cloudId')} maxLength={36}/>
        </>}
        <Input type="password" name="token" label={t('peer-sync.token')} autoComplete="off" maxLength={8192} required/>
      </>}
      {credentialRequired&&method==='jira-oauth'&&<>
        <Input dir="ltr" name="clientId" label={t('peer-sync.clientId')} maxLength={100} required/>
        <Input type="password" name="clientSecret" label={t('peer-sync.clientSecret')} autoComplete="off" maxLength={8192} required/>
      </>}
      {method==='taskcup-oauth'&&<p className="muted">{t('peer-sync.taskcupAuthHelp')} <Link to="/profile/oauth?section=peers">{t('peer-sync.profilePeers')}</Link></p>}
      {config?.authentication===method&&method!=='taskcup-oauth'&&<label className="peer-sync-toggle">
        <input type="checkbox" checked={replace} onChange={event=>setReplace(event.target.checked)}/>{t('peer-sync.replaceCredential')}
      </label>}
      {redirectUri&&method==='jira-oauth'&&<Input label={t('peer-sync.redirect')} value={redirectUri} readOnly/>}
      {config?.authentication==='jira-oauth'&&method==='jira-oauth'&&
        <div className="button-row">
          <Badge text={t(`peer-sync.authorization.${config.authorization}`)}/>
          <button type="button" className="btn" onClick={authorize} disabled={!config.enabled||task.busy||credentialRequired}>
            {t('peer-sync.authorize')}
          </button>
        </div>
      }
    </fieldset>
    <fieldset className="peer-sync-fieldset">
      <legend>{t('peer-sync.behavior')}</legend>
      <label className="peer-sync-toggle"><input type="checkbox" checked={enabled} onChange={event=>setEnabled(event.target.checked)}/>{t('peer-sync.active')}</label>
      <label className="peer-sync-toggle"><input type="checkbox" name="syncComments" defaultChecked={config?.syncComments??true}/>{t('peer-sync.comments')}</label>
      <label className="peer-sync-toggle"><input type="checkbox" name="syncAttachments" defaultChecked={config?.syncAttachments??true}/>{t('peer-sync.attachments')}</label>
      <label className="peer-sync-toggle"><input type="checkbox" name="syncWorklogs" defaultChecked={config?.syncWorklogs??false}/>{t('peer-sync.worklogs')}</label>
    </fieldset>
    <fieldset className="peer-sync-fieldset">
      <legend>{t('peer-sync.remoteScope')}</legend>
      <Input name="remoteProjects" label={t('peer-sync.remoteProjects')} hint="peer-sync.remoteProjectsHint"
        defaultValue={config?.remoteProjects?.join(', ')} maxLength={10_100} autoComplete="off"/>
    </fieldset>
    <details className="peer-sync-details">
      <summary>{t('peer-sync.statusMappings')}</summary>
      <p className="muted">{t('peer-sync.mappingHelp')}</p>
      <MappingInputs items={options.statuses} values={config?.statuses??[]} prefix="status-"/>
    </details>
    <details className="peer-sync-details">
      <summary>{t('peer-sync.priorityMappings')}</summary>
      <p className="muted">{t('peer-sync.mappingHelp')}</p>
      <MappingInputs items={options.priorities} values={config?.priorities??[]} prefix="priority-"/>
    </details>
    <details className="peer-sync-details">
      <summary>{t('peer-sync.creation')}</summary>
      <label className="peer-sync-toggle">
        <input type="checkbox" name="creationEnabled" defaultChecked={Boolean(config?.creation)}/>
        {t('peer-sync.enableCreation')}
      </label>
      <Input name="creationProject" label={t('peer-sync.creationProject')} defaultValue={config?.creation?.project} maxLength={100}/>
      <Input name="creationType" label={t('peer-sync.creationType')} defaultValue={config?.creation?.type} maxLength={100}/>
      <Field label={t('peer-sync.creationTql')}>
        <textarea name="creationTql" rows={3} maxLength={4000} defaultValue={config?.creation?.tql}/>
      </Field>
    </details>
    <FieldMappingEditor mappings={config?.fieldMappings??[]}/>
    <details className="peer-sync-details">
      <summary>{t('peer-sync.linkMappings')}</summary>
      <Field label={t('peer-sync.linkDirections')}>
        <textarea name="linkMappings" rows={3} maxLength={14_000} defaultValue={config?.linkMappings
          ?.map(mapping=>mapping.localType+' = '+(mapping.inward?'<':'')+mapping.remoteType).join('\n')}/>
      </Field>
      <p className="muted">{t(site.provider==='taskcup'?'peer-sync.linkDirectionsTaskcup':'peer-sync.linkDirectionsJira')}</p>
    </details>
    <Notice error={task.error}/>
    <div className="issue-actions issue-actions-end">
      {task.error==='PEER_SYNC_STALE'
        ? <button type="button" className="btn" onClick={refresh}>{t('peer-sync.reload')}</button>
        : <button type="submit" className="btn primary" disabled={task.busy}>{t('issues.save')}</button>}
    </div>
  </form>;
}

function SyncedIssues({path,projectId,canAdd}:{path:string;projectId:string;canAdd:boolean}) {
  const {t,date}=useText();
  const task=useTask();
  const [refresh,setRefresh]=useState(0);
  const [changing,setChanging]=useState<string>();
  const [showForm,setShowForm]=useState(false);
  const [issue,setIssue]=useState<IssueSearchResult|null>(null);
  const items=usePages<PeerSyncBinding>(path,refresh,{polling:bindingPolling});
  function changed() {setRefresh(value=>value+1);}
  function bind(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!issue || task.busy) return;
    const data=new FormData(event.currentTarget);
    void task.run(async()=>{
      await send(path,'POST',peerSyncBindingInput,{issueKey:issue.key,remoteKey:issueFormText(data,'remoteKey'),
        initial:data.get('initial')});
      setIssue(null);
      setShowForm(false);
      changed();
    });
  }
  function unlink(binding:PeerSyncBinding) {
    void task.run(async()=>{
      await command(path+'/'+binding.id+'?version='+binding.version,'DELETE');
      setChanging(undefined);
      changed();
    });
  }
  return <section className="peer-sync-pairs">
    <div className="page-heading">
      <h3>{t('peer-sync.pairs')}</h3>
      {canAdd&&<button type="button" className="btn" onClick={()=>setShowForm(value=>!value)}>{t(showForm?'issues.cancel':'peer-sync.pair')}</button>}
    </div>
    {canAdd&&showForm&&<form className="peer-sites-form peer-sync-pair-form" onSubmit={bind}>
      <IssuePicker projectId={projectId} label={t('peer-sync.localIssue')} value={issue} onChange={setIssue}/>
      <Input dir="ltr" name="remoteKey" label={t('peer-sync.remoteKey')} required/>
      <Field label={t('peer-sync.initial')}>
        <select name="initial" defaultValue="latest">
          <option value="latest">{t('peer-sync.initial.latest')}</option>
          <option value="taskcup">{t('peer-sync.initial.taskcup')}</option>
          <option value="remote">{t('peer-sync.initial.remote')}</option>
        </select>
      </Field>
      <button className="btn primary" type="submit" disabled={!issue||task.busy}>{t('peer-sync.pair')}</button>
    </form>}
    <Notice error={items.error??task.error}/>
    {!items.loaded&&!items.error&&<Loading/>}
    {items.loaded&&!items.items.length&&<p className="muted">{t('peer-sync.emptyPairs')}</p>}
    {items.items.length>0&&<ul className="peer-sites-list">
      {items.items.map(pair=><li key={pair.id} className="peer-sites-row">
        <div className="peer-sites-description">
          <div className="button-row">
            <Link to={issuePage(pair.issueKey)}>{pair.issueKey}</Link>
            {pair.remoteKey&&<><span aria-hidden="true">{t('peer-sync.pairSeparator')}</span><span>{pair.remoteKey}</span></>}
          </div>
          <div className="button-row"><Badge text={t(`peer-sync.job.${pair.state}`)}/>
            {pair.lastSyncedAt&&<time className="muted" dateTime={pair.lastSyncedAt}>{date(pair.lastSyncedAt)}</time>}
          </div>
        </div>
        {changing===pair.id?<div className="button-row">
          <button className="text-btn" type="button" onClick={()=>setChanging(undefined)}>{t('issues.cancel')}</button>
          <button className="btn" type="button" onClick={()=>unlink(pair)} disabled={task.busy}>{t('peer-sync.unlinkConfirm')}</button>
        </div>:<button className="text-btn" type="button" onClick={()=>setChanging(pair.id)}>{t('peer-sync.unlink')}</button>}
      </li>)}
    </ul>}
    {items.hasMore&&<More busy={items.busy} more={items.more}/>}
  </section>;
}
