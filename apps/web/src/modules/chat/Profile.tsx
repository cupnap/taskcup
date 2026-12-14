import {useRef,useState} from 'react';
import {Link} from 'react-router-dom';
import {chatLinkPreferencesSchema,chatLinkProofSchema,type ChatLink,type ChatLinkPreferences} from '@taskcup/shared';
import {RequestError,send} from '../../client';
import {useText} from '../../i18n';
import {Input,Notice,Title} from '../../ui/components';
import {usePages,useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {HeaderContextSlot,WorkspaceBreadcrumbs} from '../workspace/header-context';
import {ListState,ProviderName,RemoveDialog} from './common';

const path='/chat/links';

export function ChatProfileLink() {
  const {t}=useText();
  return <section className="panel chat-profile-link">
    <Icon name="bot"/>
    <div><Link to="/profile/chat">{t('chat.personalTitle')}</Link><p className="muted">{t('chat.personalHelp')}</p></div>
  </section>;
}

export function ChatProfile() {
  const {t}=useText();
  const [version,setVersion]=useState(0);
  const [remove,setRemove]=useState<ChatLink>();
  const linkButton=useRef<HTMLButtonElement>(null);
  const list=usePages<ChatLink>(path,version);
  const task=useTask();
  const refresh=()=>setVersion(value=>value+1);
  return <section className="chat-page">
    <HeaderContextSlot><WorkspaceBreadcrumbs section="chat.personalTitle"/></HeaderContextSlot>
    <Title title={t('chat.personalTitle')}><Link className="btn" to="/profile">{t('workspace.profile')}</Link></Title>
    <p className="muted">{t('chat.personalHelp')}</p>
    <section className="panel stack chat-personal-form">
      <h2>{t('chat.linkTitle')}</h2>
      <p>{t('chat.linkBefore')} <code className="chat-command">{t('chat.linkCommand')}</code> {t('chat.linkAfter')}</p>
      <form className="stack" onSubmit={event=>{
        event.preventDefault();
        const form=event.currentTarget;
        const proof=new FormData(form).get('code');
        const code=typeof proof==='string'?proof.trim():'';
        void task.run(async()=>{
          try {
            await send(path,'POST',chatLinkProofSchema,{code});
          } catch (error) {
            if (error instanceof RequestError&&error.status===404) throw new RequestError('CHAT_LINK_PROOF',404);
            throw error;
          }
          form.reset();
          refresh();
        },'chat.linked');
      }}>
        <Input label={t('chat.linkCode')} name="code" type="password" required minLength={32} maxLength={32}
          autoComplete="off" spellCheck={false} onChange={task.clear}/>
        <Notice {...task}/>
        <div><button ref={linkButton} className="btn primary" type="submit" disabled={task.busy}>{t('chat.linkSubmit')}</button></div>
      </form>
    </section>
    <h2>{t('chat.connectedAccounts')}</h2>
    {list.loaded&&!list.items.length&&<div className="panel chat-link-status"><p className="muted">{t('chat.noLinks')}</p></div>}
    {list.items.length>0&&<ul className="panel chat-records">
      {list.items.map(link=><LinkedAccount key={link.id} link={link} remove={()=>setRemove(link)}/>)}
    </ul>}
    <ListState list={list} retry={refresh}/>
    {remove&&<RemoveDialog titleKey="chat.disconnect" prompt={t('chat.disconnectPrompt',{name:remove.installationName})}
      path={path+'/'+remove.id} close={()=>setRemove(undefined)} removed={()=>{
        setRemove(undefined);
        refresh();
        requestAnimationFrame(()=>linkButton.current?.focus());
      }}/>}
  </section>;
}

function LinkedAccount({link,remove}:{link:ChatLink;remove:()=>void}) {
  const {t}=useText();
  const [preferences,setPreferences]=useState<ChatLinkPreferences>({notifications:link.notifications,securityAlerts:link.securityAlerts});
  const task=useTask();
  function save(key:keyof ChatLinkPreferences,value:boolean) {
    const next={...preferences,[key]:value};
    setPreferences(next);
    void task.run(async()=>{
      try {
        const saved=await send<ChatLink>(path+'/'+link.id,'PUT',chatLinkPreferencesSchema,next);
        setPreferences({notifications:saved.notifications,securityAlerts:saved.securityAlerts});
      } catch (error) {
        setPreferences(preferences);
        throw error;
      }
    },'workspace.saved');
  }
  return <li className="chat-record">
    <div className="chat-record-details">
      <h3>{link.installationName}</h3>
      <ProviderName provider={link.provider}/>
      <label className="chat-choice"><input type="checkbox" checked={preferences.notifications} disabled={task.busy}
        onChange={event=>save('notifications',event.currentTarget.checked)}/>{t('chat.personalNotifications')}</label>
      <label className="chat-choice"><input type="checkbox" checked={preferences.securityAlerts} disabled={task.busy}
        onChange={event=>save('securityAlerts',event.currentTarget.checked)}/>{t('chat.securityAlerts')}</label>
      <Notice {...task}/>
    </div>
    <div className="button-row chat-record-tools">
      <button className="text-btn danger" type="button" aria-label={t('chat.disconnectNamed',{name:link.installationName})}
        onClick={remove}>{t('chat.disconnect')}</button>
    </div>
  </li>;
}
