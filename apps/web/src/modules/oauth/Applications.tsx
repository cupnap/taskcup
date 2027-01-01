import {useRef,useState} from 'react';
import {command} from '../../client';
import {useSession} from '../../session';
import {useText} from '../../i18n';
import {Badge,EmptyState,Field,Input,Loading,Notice,Title} from '../../ui/components';
import {usePages,useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {HeaderContextSlot,WorkspaceBreadcrumbs} from '../workspace/header-context';
import {CredentialNotice} from './CredentialNotice';
import {ClientForm} from './ClientForm';
import type {Client} from './model';
import {ScopeTags} from './ScopeTags';

function ClientSecret({item,hide}:{item:{secret:string;id:string};hide:()=>void}) {
  const {t}=useText();
  const secret=useRef<HTMLInputElement>(null);
  const [copied,copy]=useState(false);
  return <section className="panel oauth-form" aria-label={t('oauth.secret')}>
    <Input label={t('oauth.id')} value={item.id} readOnly/>
    <Field label={t('oauth.secret')} hint="oauth.secretHelp"><input ref={secret} value={item.secret} type="text" readOnly
      spellCheck={false} autoComplete="off" onFocus={e=>e.target.select()} autoFocus/></Field>
    <div className="button-row"><button className="btn" onClick={async()=>{
      try {await navigator.clipboard.writeText(item.secret);copy(true);}
      catch {secret.current?.select();copy(document.execCommand('copy'));}
    }}><Icon name="copy"/>{t(copied?'identity.copied':'identity.copy')}</button>
      <button className="text-btn" onClick={hide}>{t('integrations.hide')}</button></div>
  </section>;
}

export function Applications({admin=false}:{admin?:boolean}) {
  const {t,number,date}=useText();
  const {user}=useSession();
  const allowed=user?.actions?.includes(admin?'oauth.manage':'oauth.self');
  const [query,search]=useState('');
  const [version,refresh]=useState(0);
  const [draft,setDraft]=useState<Client|'new'>();
  const [secret,setSecret]=useState<{id:string;secret:string}>();
  const task=useTask();
  const list=usePages<Client>(allowed?(admin?'/admin/oauth/clients':'/oauth/clients')+'?'+new URLSearchParams({q:query}):null,version);
  function saved(result:Client&{secret?:string}) {
    search('');setDraft(undefined);setSecret(result.secret?{id:result.id,secret:result.secret}:undefined);refresh(v=>v+1);
  }
  function edit(item:Client|'new') {task.clear();setSecret(undefined);setDraft(item);}
  function moderate(item:Client,change:{approved:boolean}|{enabled:boolean}) {
    if ('approved' in change&&!change.approved&&!window.confirm(t('oauth.confirmUnapprove',{name:item.name}))) return;
    void task.run(async()=>{await command('/admin/oauth/clients/'+item.id,'PATCH',
      'approved' in change&&change.approved?{...change,expected:{name:item.name,redirectUris:item.redirectUris,scopes:item.scopes}}:change);refresh(v=>v+1);},'workspace.saved');
  }
  function revokeAccess(item:Client) {
    if (!window.confirm(t('oauth.confirmRevokeApp',{name:item.name}))) return;
    void task.run(async()=>{
      await command('/admin/oauth/clients/'+item.id+'/revoke-access','POST',{expectedEnabled:item.enabled});
      refresh(value=>value+1);
    },'workspace.saved');
  }
  return <>
    {!admin&&<>
      <HeaderContextSlot><WorkspaceBreadcrumbs section="oauth.console"/></HeaderContextSlot>
      <Title title={t('oauth.console')}>{allowed&&!draft&&<button className="btn primary" onClick={()=>edit('new')}><Icon name="plus"/>{t('oauth.register')}</button>}</Title>
    </>}
    {!allowed?<Notice error="FORBIDDEN"/>:<div className="oauth-page">
      {draft?<ClientForm key={draft==='new'?'new':draft.id} client={draft==='new'?undefined:draft} close={()=>setDraft(undefined)} saved={saved}/>:<>
        {secret&&<ClientSecret key={secret.secret} item={secret} hide={()=>setSecret(undefined)}/>}
        <Input type="search" label={t('oauth.search')} maxLength={120} value={query} onChange={e=>search(e.target.value)}/>
        <CredentialNotice task={task}/><Notice error={list.error}/>
        {!list.loaded&&!list.error&&<Loading/>}
        {list.loaded&&!list.items.length&&<EmptyState icon="plug" title={t(query?'oauth.noMatches':'oauth.emptyApps')}
          hint={t(query?'oauth.noMatchesHelp':admin?'oauth.emptyAdminHelp':'oauth.emptyAppsHelp')}/>}
        {list.items.map(item=><article className="panel oauth-record" key={item.id}>
          <div className="oauth-record-head"><h2>{item.name}</h2><Badge text={t(item.enabled?'oauth.on':'oauth.off')} variant={item.enabled?'live':'neutral'}/></div>
          <p className="muted">{[t(item.serviceAccountId?'oauth.bot':item.ownerId===null?'oauth.anonymousMcp':item.distributed?'oauth.distributed':'oauth.personal'),t(item.approved?'oauth.approved':'oauth.unapproved')].join(' · ')}</p>
          <div className="oauth-value"><span>{t('oauth.id')}</span><code>{item.id}</code></div>
          {admin&&item.ownerId&&<div className="oauth-value"><span>{t('integrations.owner')}</span>{item.ownerName&&<strong>{item.ownerName}</strong>}<code>{item.ownerId}</code></div>}
          {item.metadataUrl&&<div className="oauth-value"><span>{t('oauth.metadataUrl')}</span><code>{item.metadataUrl}</code></div>}
          {item.clientUri&&<div className="oauth-value"><span>{t('oauth.site')}</span><code>{item.clientUri}</code></div>}
          {item.serviceAccountId&&<div className="oauth-value"><span>{t('oauth.bot')}</span><code>{item.serviceAccountId}</code></div>}
          {item.redirectUris.length>0&&<div className="oauth-value"><span>{t('oauth.callback')}</span>
            {item.redirectUris.map(uri=><code key={uri}>{uri}</code>)}</div>}
          <ScopeTags scopes={item.scopes}/>
          <p className="muted">{t('oauth.metrics',{grants:number(item.grants),tokens:number(item.issuedTokens)})}</p>
          {item.lastIssuedAt&&<p className="muted">{t('oauth.lastIssued',{date:date(item.lastIssuedAt)})}</p>}
          <div className="button-row">{admin?<>
            <button className="btn" disabled={task.busy} onClick={()=>moderate(item,{approved:!item.approved})}>{t(item.approved?'oauth.unapprove':'oauth.approve')}</button>
            {item.enabled
              ? <button className="btn danger" disabled={task.busy} onClick={()=>revokeAccess(item)}>{t('oauth.revokeApp')}</button>
              : <button className="btn" disabled={task.busy} onClick={()=>moderate(item,{enabled:true})}>{t('oauth.enable')}</button>}
          </>:<>
            <button className="btn" onClick={()=>edit(item)}>{t('oauth.edit')}</button>
            {item.secretConfigured&&<button className="btn" disabled={task.busy} onClick={()=>{
              if(window.confirm(t('oauth.confirmRotate',{name:item.name}))) void task.run(async()=>{
                const next=await command<{secret:string}>('/oauth/clients/'+item.id+'/rotate','POST',{});
                setSecret({id:item.id,secret:next.secret});
              });
            }}>{t('oauth.rotate')}</button>}
            <button className="text-btn danger" disabled={task.busy} onClick={()=>{
              if(window.confirm(t('oauth.confirmRemove',{name:item.name}))) void task.run(async()=>{
                await command('/oauth/clients/'+item.id,'DELETE');setSecret(undefined);refresh(v=>v+1);
              });
            }}>{t('oauth.remove')}</button>
          </>}</div>
        </article>)}
        {list.hasMore&&<button className="btn more" disabled={list.busy} onClick={list.more}>{t('workspace.more')}</button>}
      </>}
    </div>}
  </>;
}
