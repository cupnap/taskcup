import {useId,useRef,useState} from 'react';
import {useOutletContext} from 'react-router-dom';
import {
  chatIssueEventSchema,chatSubscriptionCreateSchema,chatSubscriptionInputSchema,isTqlReason,tqlMessage,
  type ChatChannel,type ChatSubscription,type Project,
} from '@taskcup/shared';
import {RequestError,send} from '../../client';
import {useText} from '../../i18n';
import {EmptyState,Field,Notice} from '../../ui/components';
import {codeOf,usePages} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {QueryEditor,type QueryProblem} from '../query/QueryEditor';
import {Dialog,DialogActions,ListState,ProviderName,RemoveDialog} from './common';

type Overlay={kind:'create'}|{kind:'edit'|'remove';item:ChatSubscription};

export function ChatProject() {
  const {base,project}=useOutletContext<{base:string;project:Project}>();
  if (!(project.readActions??project.actions).includes('chat.manage')) return <Notice error="FORBIDDEN"/>;
  return <ProjectSubscriptions key={project.id} base={base+'/chat'} project={project}/>;
}

function ProjectSubscriptions({base,project}:{base:string;project:Project}) {
  const {t}=useText();
  const [version,setVersion]=useState(0);
  const [overlay,setOverlay]=useState<Overlay>();
  const add=useRef<HTMLButtonElement>(null);
  const path=base+'/subscriptions';
  const list=usePages<ChatSubscription>(path,version);
  const channels=usePages<ChatChannel>(base+'/channels',version);
  const close=()=>setOverlay(undefined);
  const refresh=()=>setVersion(value=>value+1);
  const changed=()=>{
    close();
    refresh();
    requestAnimationFrame(()=>add.current?.focus());
  };
  const editable=project.actions.includes('chat.manage')&&!project.archived;
  return <section className="chat-page">
    <div className="page-heading">
      <h2>{t('chat.projectTitle')}</h2>
      {editable&&<button ref={add} className="btn primary" type="button" onClick={()=>setOverlay({kind:'create'})}>
        <Icon name="plus"/>{t('chat.addSubscription')}
      </button>}
    </div>
    <p className="muted">{t('chat.projectHelp')}</p>
    {editable&&<div className="chat-hint">
      <Icon name="info"/>
      <div className="chat-record-details">
        <p>{t('chat.enrollInstruction')}</p>
        <code className="chat-command">{t('chat.enrollCommand',{project:project.key})}</code>
        <p>{t('chat.channelVisibility')}</p>
      </div>
    </div>}
    {list.items.length>0&&<ul className="panel chat-records">
      {list.items.map(item=><li className="chat-record" key={item.id}>
        <div className="chat-record-details">
          <h3>{item.channel.name}</h3>
          <div className="button-row">
            <ProviderName provider={item.channel.provider}/>
            <span className="muted chat-countable">{item.channel.installationName}</span>
          </div>
          <p>{item.events.map(event=>t(`chat.event.${event}`)).join(', ')}</p>
          {item.query&&<code className="chat-filter">{item.query}</code>}
        </div>
        {editable&&<div className="button-row chat-record-tools">
          <button className="btn" type="button" aria-label={t('chat.editSubscriptionNamed',{name:item.channel.name})}
            onClick={()=>setOverlay({kind:'edit',item})}>{t('chat.editSubscription')}</button>
          <button className="text-btn danger" type="button" aria-label={t('chat.removeSubscriptionNamed',{name:item.channel.name})}
            onClick={()=>setOverlay({kind:'remove',item})}>{t('chat.removeSubscription')}</button>
        </div>}
      </li>)}
    </ul>}
    <ListState list={list} retry={refresh}/>
    {editable&&channels.items.length>0&&<details className="panel chat-registered">
      <summary>{t('chat.registeredChannels')}</summary>
      <dl className="chat-setup-list">{channels.items.map(channel=><div key={channel.id}>
        <dt>{t('chat.channelOption',{channel:channel.name,installation:channel.installationName})}</dt>
        <dd><code className="chat-value">{channel.id}</code></dd>
      </div>)}</dl>
      <ListState list={channels} retry={refresh}/>
    </details>}
    {list.loaded&&!list.items.length&&<EmptyState icon="bell" title={t('chat.noSubscriptions')} hint={t('chat.noSubscriptionsHelp')}/>}
    {editable&&(overlay?.kind==='create'||overlay?.kind==='edit')&&<SubscriptionForm path={path}
      current={overlay.kind==='edit'?overlay.item:undefined} channels={channels} retry={refresh} close={close} saved={changed}/>}
    {editable&&overlay?.kind==='remove'&&<RemoveDialog titleKey="chat.removeSubscription"
      prompt={t('chat.removeSubscriptionPrompt',{name:overlay.item.channel.name})} path={path+'/'+overlay.item.id}
      close={close} removed={changed}/>}
  </section>;
}

function SubscriptionForm({path,current,channels,retry,close,saved}:{
  path:string;current?:ChatSubscription;channels:ReturnType<typeof usePages<ChatChannel>>;retry:()=>void;close:()=>void;saved:()=>void;
}) {
  const {t,locale,lookup}=useText();
  const form=useRef<HTMLFormElement>(null);
  const warningId=useId();
  const [query,setQuery]=useState(current?.query??'');
  const [audienceConfirmed,setAudienceConfirmed]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState<string>();
  const [eventError,setEventError]=useState(false);
  const [problem,setProblem]=useState<QueryProblem>();
  return <Dialog title={t(current?'chat.editSubscription':'chat.addSubscription')} close={close} busy={busy}>
    <form ref={form} className="stack" onSubmit={event=>{
      event.preventDefault();
      if (busy||(!current&&!audienceConfirmed)) return;
      const data=new FormData(event.currentTarget);
      const events=data.getAll('events');
      setError(undefined);
      setProblem(undefined);
      setEventError(!events.length);
      if (!events.length) return;
      const channelId=current?.channelId??data.get('channelId');
      setBusy(true);
      const input={channelId,events,query};
      const save=async()=>current
        ? send(path+'/'+current.id,'PUT',chatSubscriptionInputSchema,input)
        : send(path,'POST',chatSubscriptionCreateSchema,{...input,confirmAudience:audienceConfirmed});
      void save()
        .then(saved,cause=>{
          if (cause instanceof RequestError&&cause.code==='TQL_INVALID') {
            const details=cause.details as (Partial<QueryProblem>&{reason?:unknown;value?:string})|undefined;
            setProblem({
              message:isTqlReason(details?.reason)
                ? lookup('query.diagnostic.' + details.reason,{value: details.value ?? ''}) ?? tqlMessage(details.reason,locale,details.value)
                : t('query.error.TQL_INVALID'),
              line:details?.line,column:details?.column,offset:details?.offset,
            });
          } else setError(codeOf(cause));
        }).finally(()=>setBusy(false));
    }}>
      <Field label={t('chat.channel')}>
        <select name="channelId" required data-initial-focus disabled={!!current||busy} defaultValue={current?.channelId??''}
          onChange={()=>setAudienceConfirmed(false)}>
          {current?<option value={current.channelId}>{t('chat.channelOption',{channel:current.channel.name,installation:current.channel.installationName})}</option>:<>
            <option value="">{t('chat.chooseChannel')}</option>
            {channels.items.map(channel=><option key={channel.id} value={channel.id}>{t('chat.channelOption',{channel:channel.name,installation:channel.installationName})}</option>)}
          </>}
        </select>
      </Field>
      {!current&&<ListState list={channels} retry={retry}/>}
      {!current&&channels.loaded&&!channels.items.length&&<p className="muted">{t('chat.noChannels')}</p>}
      <fieldset className="chat-event-picker">
        <legend>{t('chat.events')}</legend>
        {chatIssueEventSchema.options.map(value=><label className="chat-choice" key={value}>
          <input type="checkbox" name="events" value={value} onChange={()=>setEventError(false)}
            defaultChecked={current?.events.includes(value)??value==='issue.created'}/>{t(`chat.event.${value}`)}
        </label>)}
        {eventError&&<p className="notice error" role="alert">{t('chat.eventsRequired')}</p>}
      </fieldset>
      <div>
        <QueryEditor value={query} change={value=>{setQuery(value);setProblem(undefined);}}
          run={()=>form.current?.requestSubmit()} maxLength={8192} problem={problem}/>
        <p className="muted">{t('chat.queryHelp')}</p>
      </div>
      {!current&&<div className="chat-audience">
        <p id={warningId}>{t('chat.channelAudience')}</p>
        <label className="chat-choice">
          <input type="checkbox" checked={audienceConfirmed} onChange={event=>setAudienceConfirmed(event.currentTarget.checked)}
            aria-describedby={warningId} disabled={busy} required/>{t('chat.confirmAudience')}
        </label>
      </div>}
      <Notice error={error}/>
      <DialogActions close={close} busy={busy} submitDisabled={!current&&(!channels.items.length||!audienceConfirmed)}/>
    </form>
  </Dialog>;
}
