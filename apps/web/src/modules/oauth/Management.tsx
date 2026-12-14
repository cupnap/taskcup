import {useState} from 'react';
import {Link,useSearchParams} from 'react-router-dom';
import {command} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {EmptyState,Field,Input,Loading,Notice,Title} from '../../ui/components';
import {usePages,useResource,useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {HeaderContextSlot,WorkspaceBreadcrumbs} from '../workspace/header-context';
import {AdminPeers,PersonalPeers} from './Peers';
import {Applications} from './Applications';
import {lines,scopeLabels,type Grant} from './model';

const policyPath='/admin/oauth/policy';
type Policy={approvalRequired:boolean;allowedDomains:string[]};

export function OAuthProfileLink() {
  const {t}=useText();
  return <section className="panel int-profile-link"><Icon name="plug"/><div>
    <Link to="/profile/oauth">{t('oauth.connected')}</Link><p>{t('oauth.profileHelp')}</p>
    <Link to="/profile/oauth/developer">{t('oauth.console')}</Link>
  </div></section>;
}

export function GrantList({admin=false}:{admin?:boolean}) {
  const {t,date}=useText();
  const {user}=useSession();
  const [version,refresh]=useState(0);
  const task=useTask();
  const allowed=user?.actions?.includes(admin?'oauth.manage':'oauth.self');
  const path=admin?'/admin/oauth/grants':'/profile/oauth/grants';
  const list=usePages<Grant>(allowed?path:null,version);
  return <>
    {!allowed?<Notice error="FORBIDDEN"/>:<div className="oauth-page">
      <Notice {...task}/><Notice error={list.error}/>
      {!list.loaded&&!list.error&&<Loading/>}
      {list.loaded&&!list.items.length&&<EmptyState icon="lock" title={t(admin?'oauth.emptyAdminGrants':'oauth.emptyGrants')}
        hint={t(admin?'oauth.emptyAdminGrantsHelp':'oauth.emptyGrantsHelp')}/>}
      {list.items.map(grant=><article className="panel oauth-record" key={grant.id}><h2>{grant.name}</h2>
        {admin&&<p>{grant.userName}</p>}
        <div className="oauth-value"><span>{t('oauth.resource')}</span><code>{grant.resource}</code></div>
        <p className="muted">{t('oauth.granted',{date:date(grant.createdAt)})}</p>
        <ul className="oauth-tags" aria-label={t('oauth.access')}>{grant.scopes.map(scope=><li key={scope}>{t(scopeLabels[scope])}</li>)}</ul>
        <div><button className="btn danger" disabled={task.busy} onClick={()=>{
          if(window.confirm(t('oauth.confirmRevoke',{name:grant.name}))) void task.run(async()=>{
            await command(path+'/'+grant.id,'DELETE');refresh(v=>v+1);
          });
        }}>{t('oauth.revoke')}</button></div>
      </article>)}
      {list.hasMore&&<button className="btn more" disabled={list.busy} onClick={list.more}>{t('workspace.more')}</button>}
    </div>}
  </>;
}

export function ConnectedApps() {
  const {t}=useText();
  const {user}=useSession();
  const [params]=useSearchParams();
  const peers=params.get('section')==='peers';
  return <>
    <HeaderContextSlot><WorkspaceBreadcrumbs section="oauth.connected"/></HeaderContextSlot>
    <Title title={t('oauth.connected')}><Link className="btn" to="/profile/oauth/developer">{t('oauth.console')}</Link></Title>
    {user?.actions?.includes('oauth.self')?<div className="oauth-page">
      <nav className="policy-nav" aria-label={t('oauth.connected')}>
        <Link to="/profile/oauth" aria-current={!peers?'page':undefined}>{t('oauth.grants')}</Link>
        <Link to="?section=peers" aria-current={peers?'page':undefined}>{t('oauth.peers')}</Link>
      </nav>
      {peers?<PersonalPeers/>:<GrantList/>}
    </div>:<Notice error="FORBIDDEN"/>}
  </>;
}

function PolicyForm({policy}:{policy:Policy}) {
  const {t}=useText();
  const task=useTask();
  return <form className="panel oauth-form" onSubmit={event=>{
    event.preventDefault();
    const data=new FormData(event.currentTarget);
    void task.run(async()=>{
      await command(policyPath,'PUT',{approvalRequired:data.has('approvalRequired'),allowedDomains:lines(data.get('allowedDomains'))});
    },'workspace.saved');
  }}>
    <label className="oauth-check"><input name="approvalRequired" type="checkbox" defaultChecked={policy.approvalRequired}
      aria-describedby="oauth-approval-hint"/>{t('oauth.requireApproval')}</label>
    <p id="oauth-approval-hint" className="muted">{t('oauth.approvalHelp')}</p>
    <Field label={t('oauth.domains')} hint="oauth.domainsHelp"><textarea rows={3} name="allowedDomains" defaultValue={policy.allowedDomains.join('\n')}
      placeholder={t('oauth.domainExample')} spellCheck={false} autoCapitalize="off"/></Field>
    <Notice {...task}/><div><button className="btn primary" disabled={task.busy}>{t('workspace.save')}</button></div>
  </form>;
}

function PeerConnection() {
  const {t}=useText();
  return <details className="panel oauth-peer"><summary>{t('oauth.peer')}</summary>
    <p>{t('oauth.peerHelp')}</p>
    <Input label={t('oauth.issuer')} value={window.location.origin} readOnly onFocus={e=>e.target.select()}/>
    <div className="button-row">
      <Link to="/profile/oauth/developer">{t('oauth.console')}</Link>
      <Link to="/admin/sso">{t('oauth.sso')}</Link>
      <a href="/.well-known/openid-configuration" target="_blank" rel="noreferrer">{t('oauth.discovery')}</a>
    </div>
  </details>;
}

const sections=['policy','apps','grants','peers'] as const;
export function OAuthAdmin() {
  const {t}=useText();
  const {user}=useSession();
  const [params]=useSearchParams();
  const section=sections.find(tab=>tab===params.get('section'))??'policy';
  const allowed=user?.actions?.includes('oauth.manage');
  const policy=useResource<Policy>(allowed&&section==='policy'?policyPath:null);
  return <><Title title={t('oauth.admin')}/>
    {!allowed?<Notice error="FORBIDDEN"/>:<div className="oauth-page">
      <nav className="policy-nav" aria-label={t('oauth.admin')}>{sections.map(tab=>
        <Link to={'?section='+tab} key={tab} aria-current={section===tab?'page':undefined}>{t(`oauth.${tab}`)}</Link>)}</nav>
      {section==='apps'?<Applications admin/>:section==='grants'?<GrantList admin/>:section==='peers'?<AdminPeers/>:<>
        {policy.error?<Notice error={policy.error}/>:policy.data?<PolicyForm policy={policy.data}/>:<Loading/>}
        <PeerConnection/>
      </>}
    </div>}
  </>;
}
