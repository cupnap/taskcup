import {useRef, useState} from 'react';
import {useSearchParams} from 'react-router-dom';
import {chatInstallationCreateSchema,chatProviderSchema,type ChatInstallation,type ChatProvider} from '@taskcup/shared';
import {command,send} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Badge,EmptyState,Field,Input,Notice,Title} from '../../ui/components';
import {usePages,useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {ChatAdminNavigation,Dialog,DialogActions,ListState,ProviderName,RemoveDialog} from './common';

const path='/admin/chat/installations';
type Overlay={kind:'create'}|{kind:'setup'|'remove';app:ChatInstallation};

export function ChatAdmin() {
  const {user}=useSession();
  return user?.actions?.includes('chat.admin')?<Installations/>:<Notice error="FORBIDDEN"/>;
}

function Installations() {
  const {t}=useText();
  const [params]=useSearchParams();
  const [overlay,setOverlay]=useState<Overlay>();
  const [version,setVersion]=useState(0);
  const list=usePages<ChatInstallation>(path,version);
  const add=useRef<HTMLButtonElement>(null);
  const result=params.get('slack');
  const close=()=>setOverlay(undefined);
  const refresh=()=>setVersion(previous=>previous+1);
  const changed=()=>{
    close();
    refresh();
    requestAnimationFrame(()=>add.current?.focus());
  };
  return <section className="chat-page">
    <Title title={t('chat.title')}>
      <button ref={add} className="btn primary" type="button" onClick={()=>setOverlay({kind:'create'})}><Icon name="plus"/>{t('chat.addInstallation')}</button>
    </Title>
    <ChatAdminNavigation/>
    <p className="muted">{t('chat.adminHelp')}</p>
    {result==='connected'&&<Notice success="chat.slackConnected"/>}
    {result==='denied'&&<p className="notice error" role="alert">{t('chat.slackDenied')}</p>}
    {list.items.length>0&&<ul className="panel chat-records">
      {list.items.map(app=><li className="chat-record" key={app.id}>
        <div className="chat-record-title">
          <h3>{app.name}</h3>
          <div className="button-row">
            <ProviderName provider={app.provider}/>
            <Badge variant={app.connected?'live':'neutral'} text={t(app.provider==='teams'?'chat.teamsConfigured':
              app.connected?'chat.connected':app.disabled?'chat.slackDisabled':'chat.slackPending')}/>
          </div>
        </div>
        <div className="button-row chat-record-tools">
          <button className="btn" type="button" aria-label={t('chat.setupNamed',{name:app.name})}
            onClick={()=>setOverlay({kind:'setup',app})}>{t('chat.setup')}</button>
          <button className="text-btn danger" type="button" aria-label={t('chat.removeInstallationNamed',{name:app.name})}
            onClick={()=>setOverlay({kind:'remove',app})}>{t('chat.removeInstallation')}</button>
        </div>
      </li>)}
    </ul>}
    <ListState list={list} retry={refresh}/>
    {list.loaded&&!list.items.length&&<EmptyState icon="plug" title={t('chat.noInstallations')} hint={t('chat.noInstallationsHelp')}/>}
    {overlay?.kind==='create'&&<InstallationForm close={close} saved={changed}/>}
    {overlay?.kind==='setup'&&<Setup app={overlay.app} close={close}/>}
    {overlay?.kind==='remove'&&<RemoveDialog titleKey="chat.removeInstallation" close={close} removed={changed}
      prompt={t('chat.removeInstallationPrompt',{name:overlay.app.name})} path={path+'/'+overlay.app.id}/>}
  </section>;
}

function InstallationForm({close,saved}:{close:()=>void;saved:()=>void}) {
  const {t}=useText();
  const [provider,setProvider]=useState<ChatProvider>('slack');
  const task=useTask();
  return <Dialog title={t('chat.addInstallation')} close={close} busy={task.busy}>
    <form className="stack" onSubmit={event=>{
      event.preventDefault();
      const settings=Object.fromEntries(new FormData(event.currentTarget));
      void task.run(async()=>{
        await send(path,'POST',chatInstallationCreateSchema,settings);
        saved();
      });
    }}>
      <Input label={t('chat.name')} name="name" required maxLength={120} data-initial-focus/>
      <Field label={t('chat.provider')}>
        <select name="provider" value={provider} onChange={event=>setProvider(chatProviderSchema.parse(event.currentTarget.value))}>
          {chatProviderSchema.options.map(value=><option key={value} value={value}>{t(`chat.provider.${value}`)}</option>)}
        </select>
      </Field>
      <p className="muted">{t(provider==='slack'?'chat.slackCredentials':'chat.teamsCredentials')}</p>
      <div className="stack" key={provider}>
        <Input dir="ltr" label={t('chat.appId')} name="appId" required maxLength={36} spellCheck={false} autoComplete="off"/>
        {provider==='slack'
          ? <Input dir="ltr" label={t('chat.clientId')} name="clientId" required maxLength={49} spellCheck={false} autoComplete="off"/>
          : <Input dir="ltr" label={t('chat.tenantId')} name="tenantId" required maxLength={36} spellCheck={false} autoComplete="off"/>}
        <Input label={t('chat.clientSecret')} name="clientSecret" type="password" required minLength={16} maxLength={1024} autoComplete="off"/>
        {provider==='slack'&&<Input label={t('chat.signingSecret')} name="signingSecret" type="password" required minLength={16} maxLength={1024} autoComplete="off"/>}
      </div>
      <Notice error={task.error}/>
      <DialogActions close={close} busy={task.busy}/>
    </form>
  </Dialog>;
}

function Setup({app,close}:{app:ChatInstallation;close:()=>void}) {
  const {t}=useText();
  const task=useTask();
  const base=window.location.origin+'/api/chat/'+app.provider+'/'+app.id;
  const endpoints=app.provider==='teams'?[['chat.teamsEndpoint','/activities']] as const:[
    ['chat.oauthEndpoint','/oauth/callback'],
    ['chat.eventsEndpoint','/events'],
    ['chat.commandsEndpoint','/commands'],
    ['chat.interactionEndpoint','/interactions'],
  ] as const;
  return <Dialog title={t('chat.setupNamed',{name:app.name})} close={close} busy={task.busy} footer={
    <div className="button-row chat-dialog-actions">
      <button className="btn" type="button" onClick={close} disabled={task.busy}>{t('workspace.close')}</button>
      {app.provider==='slack'&&<button className="btn primary" type="button" disabled={task.busy} onClick={()=>void task.run(async()=>{
        const {url}=await command<{url:string}>(path+'/'+app.id+'/slack/oauth','POST',{});
        window.location.assign(url);
      })}>{t(app.connected||app.disabled?'chat.slackReauthorize':'chat.slackAuthorize')}</button>}
      {app.provider==='teams'&&<a className="btn primary" href={'/api'+path+'/'+app.id+'/teams/package'} download>{t('chat.manifest')}</a>}
    </div>
  }>
    <div className="stack chat-setup">
      {app.disabled&&<p className="notice error">{t('chat.slackDisabled')}</p>}
      <p>{t(app.provider==='slack'?'chat.setupSlack':'chat.setupTeams')}</p>
      {endpoints.map(([key,suffix])=><Field key={key} label={t(key)}>
        <textarea className="chat-endpoint" value={base+suffix} readOnly rows={2} onFocus={event=>event.currentTarget.select()}/>
      </Field>)}
      {app.provider==='slack'&&<>
        <p className="muted">{t('chat.setupSlackMessages')}</p>
        <p className="muted">{t('chat.setupSlackShortcut')}</p>
      </>}
      <Notice error={task.error}/>
    </div>
  </Dialog>;
}
