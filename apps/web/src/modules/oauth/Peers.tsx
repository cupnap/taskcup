import {useState} from 'react';
import {Link} from 'react-router-dom';
import type {Page} from '@taskcup/shared';
import {command,RequestError} from '../../client';
import {useText} from '../../i18n';
import {Badge,EmptyState,Input,Loading,Notice} from '../../ui/components';
import {usePages,useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {scopeLabels,type OAuthScope} from './model';

type Peer={id:string;name:string;origin:string;scopes:OAuthScope[]};
type AdminPeer=Peer&{clientId:string;enabled:boolean;secretConfigured:boolean;redirectUri:string};
type PersonalPeer=Peer&{status:'disconnected'|'pending'|'connected'|'error';resources:{id:string;name:string;url:string;scopes:string[]}[]};
const adminPath='/admin/oauth/peers';
const profilePath='/profile/oauth/peers';
const peerScopes=['read','write','project:admin','system:admin','offline_access'] as const;
const poll={interval:1500,until:(result:Page<PersonalPeer>|undefined)=>!result?.items.some(peer=>peer.status==='pending')};

function Editor({peer,close,saved}:{peer?:AdminPeer;close:()=>void;saved:()=>void}) {
  const {t}=useText();
  const task=useTask();
  const [publicClient,setPublicClient]=useState(false);
  return <form className="panel oauth-form" onSubmit={event=>{
    event.preventDefault();
    const data=new FormData(event.currentTarget);
    void task.run(async()=>{
      const input={name:data.get('name'),clientId:data.get('clientId'),scopes:data.getAll('scope'),
        secret:publicClient?null:data.get('secret')||undefined};
      if(peer) await command(adminPath+'/'+peer.id,'PATCH',{...input,enabled:data.has('enabled')});
      else await command(adminPath,'POST',{...input,origin:data.get('origin')});
      saved();
    });
  }}>
    <h2>{t(peer?'oauth.edit':'oauth.addPeer')}</h2>
    <div className="oauth-grid">
      <Input label={t('oauth.peerName')} name="name" required maxLength={120} defaultValue={peer?.name} autoFocus/>
      <Input label={t('oauth.peerOrigin')} name="origin" type="url" readOnly={!!peer} required defaultValue={peer?.origin}/>
    </div>
    <div className="oauth-grid">
      <Input dir="ltr" label={t('oauth.id')} name="clientId" required maxLength={254} defaultValue={peer?.clientId} autoComplete="off" spellCheck={false}/>
      <Input label={t('oauth.secret')} name="secret" type="password" autoComplete="new-password" disabled={publicClient}
        hint={peer?.secretConfigured?'oauth.existingPeerSecret':'oauth.peerSecretHelp'} maxLength={2048}/>
    </div>
    {peer?.secretConfigured&&<label className="oauth-check"><input type="checkbox" checked={publicClient} onChange={event=>setPublicClient(event.target.checked)}/>
      {t('oauth.removeSecret')}</label>}
    <Input label={t('oauth.returns')} readOnly value={peer?.redirectUri??new URL('/api/oauth/peers/callback',window.location.origin).href} hint="oauth.peerCallbackHelp"/>
    <fieldset className="oauth-scopes"><legend>{t('oauth.access')}</legend>{peerScopes.map(scope=>
      <label className="oauth-check" key={scope}><input type="checkbox" name="scope" value={scope}
        defaultChecked={peer?peer.scopes.includes(scope):['read','offline_access'].includes(scope)}/>{t(scopeLabels[scope])}</label>)}</fieldset>
    {peer&&<label className="oauth-check"><input name="enabled" type="checkbox" defaultChecked={peer.enabled}/>{t('oauth.on')}</label>}
    <Notice {...task}/><div className="button-row">
      <button className="btn primary" disabled={task.busy}>{t('oauth.savePeer')}</button>
      <button className="btn" type="button" disabled={task.busy} onClick={close}>{t('workspace.cancel')}</button>
    </div>
  </form>;
}

export function AdminPeers() {
  const {t}=useText();
  const [version,setVersion]=useState(0);
  const [form,setForm]=useState<AdminPeer|'new'>();
  const peers=usePages<AdminPeer>(adminPath,version);
  const task=useTask();
  if(form) return <Editor peer={form==='new'?undefined:form} close={()=>setForm(undefined)} saved={()=>{setForm(undefined);setVersion(v=>v+1);}}/>;
  return <>
    <div><button className="btn primary" onClick={()=>setForm('new')}><Icon name="plus"/>{t('oauth.addPeer')}</button></div>
    <Notice error={peers.error??task.error}/>
    {!peers.loaded&&!peers.error&&<Loading/>}
    {peers.loaded&&!peers.items.length&&<EmptyState icon="nodes" title={t('oauth.noPeers')} hint={t('oauth.noAdminPeersHelp')}/>}
    {peers.items.map(peer=><article key={peer.id} className="panel oauth-record">
      <div className="oauth-record-head"><h2>{peer.name}</h2><Badge variant={peer.enabled?'live':'neutral'} text={t(peer.enabled?'oauth.on':'oauth.off')}/></div>
      <div className="oauth-value"><span>{t('oauth.peerOrigin')}</span><code>{peer.origin}</code></div>
      <div className="oauth-value"><span>{t('oauth.returns')}</span><code>{peer.redirectUri}</code></div>
      <div className="button-row"><button type="button" className="btn" onClick={()=>setForm(peer)}>{t('oauth.edit')}</button>
        <button type="button" className="text-btn danger" disabled={task.busy} onClick={()=>{
          if (window.confirm(t('oauth.removePeerConfirm',{name:peer.name}))) void task.run(async()=>{
            await command(adminPath+'/'+peer.id,'DELETE');setVersion(v=>v+1);
          });
        }}>{t('oauth.deletePeer')}</button></div>
    </article>)}
    {peers.hasMore&&<button className="btn more" disabled={peers.busy} onClick={peers.more}>{t('workspace.more')}</button>}
    <Link to="/profile/oauth?section=peers">{t('oauth.myPeers')}</Link>
  </>;
}

export function PersonalPeers() {
  const {t}=useText();
  const [version,setVersion]=useState(0);
  const peers=usePages<PersonalPeer>(profilePath,version,{polling:poll});
  const task=useTask();
  function connect(peer:PersonalPeer) {
    void task.run(async()=>{
      const result=await command<{url:string}>(profilePath+'/'+peer.id+'/connect','POST',{});
      const url=new URL(result.url);
      if(url.protocol!=='https:'||url.origin!==new URL(peer.origin).origin) throw new RequestError('INVALID_INPUT',400);
      window.location.assign(url.href);
    });
  }
  return <>
    <Notice error={peers.error??task.error}/>
    {!peers.loaded&&!peers.error&&<Loading/>}
    {peers.loaded&&!peers.items.length&&<EmptyState icon="nodes" title={t('oauth.noPeers')} hint={t('oauth.noPeersHelp')}/>}
    {peers.items.map(peer=><article key={peer.id} className="panel oauth-record">
      <div className="oauth-record-head"><h2>{peer.name}</h2><Badge variant={peer.status==='connected'?'live':'neutral'} text={t(`oauth.peer.${peer.status}`)}/></div>
      <code>{peer.origin}</code>
      <ul className="oauth-tags" aria-label={t('oauth.access')}>{peer.scopes.map(scope=><li key={scope}>{t(scopeLabels[scope])}</li>)}</ul>
      {peer.resources.length>0&&<div className="oauth-value"><span>{t('oauth.resources')}</span>
        {peer.resources.map(resource=><div key={resource.id}>{resource.name} <code>{resource.url}</code></div>)}</div>}
      <div className="button-row">
        {(peer.status==='disconnected'||peer.status==='error')&&<button className="btn primary" disabled={task.busy} onClick={()=>connect(peer)}>{t('oauth.connect')}</button>}
        {peer.status==='connected'&&<button className="btn" disabled={task.busy} onClick={()=>void task.run(async()=>{
          await command(profilePath+'/'+peer.id+'/refresh','POST',{});setVersion(v=>v+1);
        })}>{t('oauth.refresh')}</button>}
        {peer.status!=='disconnected'&&<button className="text-btn danger" disabled={task.busy} onClick={()=>{
          if (window.confirm(t('oauth.disconnectConfirm',{name:peer.name}))) void task.run(async()=>{
            await command(profilePath+'/'+peer.id,'DELETE');setVersion(v=>v+1);
          });
        }}>{t('oauth.disconnect')}</button>}
      </div>
    </article>)}
    {peers.hasMore&&<button className="btn more" disabled={peers.busy} onClick={peers.more}>{t('workspace.more')}</button>}
  </>;
}
