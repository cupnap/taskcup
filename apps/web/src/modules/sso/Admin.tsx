import {useId, useState} from 'react';
import {Link, useSearchParams} from 'react-router-dom';
import type {DirectoryEntry} from '@taskcup/shared';
import {command} from '../../client';
import {hasAction} from '../../feature';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Avatar, Field, Input, Loading, Notice, Title} from '../../ui/components';
import {usePages, useResource, useTask} from '../../ui/hooks';
import {Domains} from './Domains';
import {Providers} from './Providers';
import {DirectoryControls, useSsoDirectory} from './Directory';
import type {Policy, Provider} from './types';

const tabs = ['providers','domains','accounts','policy'] as const;
export function SsoAdmin() {
  const {t} = useText();
  const {user} = useSession();
  const [params] = useSearchParams();
  const section = tabs.find(tab=>tab===params.get('section')) ?? 'providers';
  return <>
    <Title title={t('sso.title')} />
    {!hasAction('sso.manage',user?.actions) ? <Notice error="FORBIDDEN" /> : <div className="sso-admin">
      <nav className="sso-tabs" aria-label={t('sso.title')}>{tabs.map(tab=><Link key={tab}
        to={'?section='+tab} aria-current={tab===section?'page':undefined}>{t(`sso.${tab}`)}</Link>)}</nav>
      {section==='providers'?<Providers />:section==='domains'?<Domains />:section==='accounts'?<Accounts />:<PolicyPage />}
    </div>}
  </>;
}

function Accounts() {
  const {t} = useText();
  const list = useSsoDirectory<{id:string;name:string;email:string;domain:string}>('accounts');
  return <section className="panel sso-panel" aria-labelledby="sso-accounts">
    <h2 id="sso-accounts">{t('sso.accounts')}</h2>
    <DirectoryControls {...list.controls} />
    <Notice error={list.error} />
    {!list.loaded && !list.error && <Loading />}
    {list.loaded && !list.items.length && <p className="muted">{t(list.filtered?'sso.noMatches':'sso.emptyAccounts')}</p>}
    {list.items.length>0 && <ul className="security-records">{list.items.map(row=><li key={row.id} className="security-record">
      <div className="person"><Avatar name={row.name} /><div><strong>{row.name}</strong><small dir="ltr">{row.email}</small></div></div><Link className="btn" to="/admin/users" state={{managedEmail:row.email}}>{t('sso.manageAccount')}</Link>
    </li>)}</ul>}
    {list.hasMore && <button className="text-btn" onClick={list.more} disabled={list.busy}>{t('workspace.more')}</button>}
  </section>;
}

const policyUrl = '/admin/sso/policy';
function PolicyPage() {
  const {data,error} = useResource<Policy>(policyUrl);
  if (error) return <Notice error={error} />;
  return data ? <PolicyForm policy={data} /> : <Loading />;
}

function PolicyForm({policy}:{policy:Policy}) {
  const {t, number} = useText();
  const task = useTask();
  const [selectedGroups,setSelectedGroups] = useState(policy.requireSsoGroupIds);
  const [selectedProviders,setSelectedProviders] = useState(policy.allowedProviderIds);
  const [filter,setFilter] = useState('');
  const [providerFilter,setProviderFilter] = useState('');
  const tokenHint = useId();
  const groups = usePages<DirectoryEntry>('/permissions/directory/groups' + (filter ? '?' + new URLSearchParams({q:filter}):''));
  const providers = usePages<Provider>('/admin/sso/providers' + (providerFilter ? '?' + new URLSearchParams({q:providerFilter}):''));
  return <form className="panel sso-panel stack" onSubmit={event=>{
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void task.run(async ()=>{
      await command(policyUrl,'PUT',{signup:data.get('signup'),restrictInvites:data.has('restrictInvites'),
        requireSsoGroupIds:selectedGroups,allowedProviderIds:selectedProviders,blockPersonalTokens:data.has('blockPersonalTokens')});
    },'workspace.saved');
  }}>
    <h2>{t('sso.policy')}</h2>
    <Field label={t('sso.signupMode')}><select name="signup" defaultValue={policy.signup}>
      <option value="closed">{t('sso.closed')}</option><option value="approved">{t('sso.approvedMode')}</option><option value="public">{t('sso.public')}</option>
    </select></Field>
    <label className="security-check"><input type="checkbox" name="restrictInvites" defaultChecked={policy.restrictInvites} />{t('sso.invites')}</label>
    <fieldset className="sso-groupbox"><legend>{t('sso.requiredGroups')}</legend>
      <Input label={t('mfa.groupSearch')} type="search" value={filter} maxLength={120} onChange={event=>setFilter(event.target.value)} />
      <Notice error={groups.error} />
      {!groups.loaded && !groups.error && <Loading />}
      {groups.loaded && !groups.items.length && <p className="muted">{t(filter?'mfa.groupsNoResults':'mfa.groupsNone')}</p>}
      {groups.items.map(group=><label key={group.id} className="security-check">
        <input type="checkbox" checked={selectedGroups.includes(group.id)} onChange={event=>setSelectedGroups(event.target.checked?
          [...selectedGroups,group.id]:selectedGroups.filter(id=>id!==group.id))} />{group.name}
      </label>)}
      {groups.hasMore && <button type="button" className="text-btn" onClick={groups.more} disabled={groups.busy}>{t('workspace.more')}</button>}
      <Link to="/admin/permissions/directory">{t('mfa.groupDirectory')}</Link>
    </fieldset>
    <fieldset className="sso-groupbox"><legend>{t('sso.allowedProviders')}</legend>
      <p className="muted">{t('sso.allowedProvidersHelp')}</p>
      <Input label={t('sso.search.providers')} type="search" value={providerFilter} maxLength={254}
        onChange={event=>setProviderFilter(event.target.value)} />
      <p className="muted">{t('sso.selectedProviders',{count:number(selectedProviders.length)})}</p>
      <Notice error={providers.error} />
      {!providers.loaded && !providers.error && <Loading />}
      {providers.loaded && !providers.items.length && <p className="muted">{t(providerFilter?'sso.noMatches':'sso.emptyProviders')}</p>}
      {providers.items.map(provider=><label key={provider.id} className="security-check">
        <input type="checkbox" checked={selectedProviders.includes(provider.id)} onChange={event=>setSelectedProviders(event.target.checked?
          [...selectedProviders,provider.id]:selectedProviders.filter(id=>id!==provider.id))} />
        <span>{provider.name}{!provider.enabled && <small className="muted"> {t('sso.off')}</small>}</span>
      </label>)}
      {providers.hasMore && <button type="button" className="text-btn" onClick={providers.more} disabled={providers.busy}>{t('workspace.more')}</button>}
      <Link to="?section=providers">{t('sso.manageProviders')}</Link>
    </fieldset>
    <div className="stack">
      <label className="security-check"><input type="checkbox" name="blockPersonalTokens" defaultChecked={policy.blockPersonalTokens}
        aria-describedby={tokenHint} />{t('sso.blockPersonalTokens')}</label>
      <p className="muted" id={tokenHint}>{t('sso.blockPersonalTokensHelp')}</p>
    </div>
    <p className="muted">{t('sso.recovery')}</p>
    <Notice {...task} />
    <div className="button-row"><button className="btn primary" disabled={task.busy}>{t('workspace.save')}</button></div>
  </form>;
}
