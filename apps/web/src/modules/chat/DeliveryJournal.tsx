import {useRef,useState} from 'react';
import {chatDeliveryRetrySchema,type ChatDeliveryItem} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Badge,EmptyState,Notice,Title} from '../../ui/components';
import {usePages,useTask} from '../../ui/hooks';
import {ChatAdminNavigation,chatJournalPath,Dialog,DialogActions,ListState,ProviderName} from './common';

export function ChatDeliveryJournal() {
  const {user}=useSession();
  return user?.actions?.includes('chat.admin')?<Deliveries/>:<Notice error="FORBIDDEN"/>;
}

function Deliveries() {
  const {t,date,number}=useText();
  const [version,setVersion]=useState(0);
  const [selected,setSelected]=useState<ChatDeliveryItem>();
  const refreshButton=useRef<HTMLButtonElement>(null);
  const requeued=useRef(false);
  const list=usePages<ChatDeliveryItem>(chatJournalPath,version);
  const task=useTask();
  const refresh=()=>setVersion(value=>value+1);
  return <section className="chat-page">
    <Title title={t('chat.deliveryJournal')}>
      <button ref={refreshButton} type="button" className="btn" onClick={refresh}>{t('chat.refreshJournal')}</button>
    </Title>
    <ChatAdminNavigation journal/>
    <Notice success={task.success}/>
    {list.items.length>0&&<ul className="panel chat-records">
      {list.items.map(item=><li className="chat-record" key={item.id}>
        <div className="chat-record-details">
          <div className="button-row">
            <ProviderName provider={item.provider}/>
            <Badge variant={item.state==='sent'?'live':'neutral'} text={t(`chat.deliveryState.${item.state}`)}/>
          </div>
          <div className="button-row muted chat-delivery-meta">
            <time dateTime={item.createdAt}>{date(item.createdAt)}</time>
            <span>{t('chat.deliveryAttempts',{count:number(item.attempts)})}</span>
          </div>
        </div>
        {item.retryable&&<div className="button-row chat-record-tools">
          <button className="btn" type="button" onClick={()=>{task.clear();requeued.current=false;setSelected(item);}}>{t('chat.retryDelivery')}</button>
        </div>}
      </li>)}
    </ul>}
    <ListState list={list} retry={refresh}/>
    {list.loaded&&!list.items.length&&<EmptyState icon="bot" title={t('chat.noDeliveries')} hint={t('chat.noDeliveriesHelp')}/>}
    {selected&&<Dialog title={t('chat.retryDelivery')} close={()=>setSelected(undefined)} busy={task.busy}
      focusAfterClose={()=>requeued.current?refreshButton.current:null}>
      <form className="stack" onSubmit={event=>{
        event.preventDefault();
        void task.run(async()=>{
          await send(chatJournalPath+'/'+selected.id+'/retry','POST',chatDeliveryRetrySchema,{allowDuplicate:true});
          requeued.current=true;
          setSelected(undefined);
          refresh();
        },'chat.deliveryRequeued');
      }}>
        <p>{t('chat.duplicateWarning')}</p>
        <Notice error={task.error}/>
        <DialogActions close={()=>setSelected(undefined)} busy={task.busy} submit="chat.retryDelivery" dangerous/>
      </form>
    </Dialog>}
  </section>;
}
