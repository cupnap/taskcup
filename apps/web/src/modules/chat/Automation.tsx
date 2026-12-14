import {useState} from 'react';
import type {ChatChannel} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field,Input} from '../../ui/components';
import {usePages} from '../../ui/hooks';
import {ListState} from './common';

export const chatSendAction='chat.send';

export function ChatSendFields({projectId,config,change}:{
  projectId?:string;config:Record<string,string>;change:(config:Record<string,string>)=>void;
}) {
  const {t}=useText();
  const [revision,setRevision]=useState(0);
  const channels=usePages<ChatChannel>(projectId?'/projects/'+projectId+'/chat/channels':null,revision);
  const channelId=config.channelId??'';
  const update=(key:string,value:string)=>change({...config,[key]:value});
  return <>
    {projectId?<div className="chat-record-details">
      <Field label={t('chat.channel')}>
        <select required value={channelId} onChange={event=>update('channelId',event.currentTarget.value)}>
          <option value="">{t('chat.chooseChannel')}</option>
          {channelId&&!channels.items.some(channel=>channel.id===channelId)&&
            <option value={channelId}>{t('chat.unavailableChannel')}</option>}
          {channels.items.map(channel=><option key={channel.id} value={channel.id}>{t('chat.channelOption',
            {channel:channel.name,installation:channel.installationName})}</option>)}
        </select>
      </Field>
      <ListState list={channels} retry={()=>setRevision(value=>value+1)}/>
      {channels.loaded&&!channels.items.length&&<p className="muted">{t('chat.noChannels')}</p>}
    </div>:<>
      <Input label={t('chat.automationChannelId')} hint="chat.automationChannelHelp" required maxLength={36} value={channelId}
        onChange={event=>update('channelId',event.currentTarget.value)}/>
      <p className="muted">{t('chat.automationScopeHelp')}</p>
    </>}
    <Field label={t('chat.automationMessage')}>
      <textarea required maxLength={3000} rows={3} value={config.message??''} onChange={event=>{
        const input=event.currentTarget;
        input.setCustomValidity(input.value.includes('{{')?t('chat.automationPlainText'):'');
        update('message',input.value);
      }}/>
    </Field>
  </>;
}
