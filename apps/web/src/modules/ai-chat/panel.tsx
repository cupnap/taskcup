import {issuePage,issuePagePattern} from '../issues/api';
import {useEffect,useId,useRef,useState,type FormEvent} from 'react';
import {Link,matchPath,useMatch} from 'react-router-dom';
import {aiChatDecisionSchema,aiChatPromptSchema,idSchema,issueKeySchema,type AiChatAction,type AiChatRow,type AiChatTurn} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Field,Loading,Notice} from '../../ui/components';
import {usePages,useResource,useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {useAiAvailability} from '../ai/availability';
import {AiJobStatus} from '../ai/jobs';

const path='/ai/chat';
const poll={interval:1000,until:(turn?:AiChatTurn)=>!turn || turn.job.status==='succeeded' || turn.job.status==='failed'};

function SourceLink({url,title}:{url:string;title:string}) {
  const match=matchPath(issuePagePattern,url);
  if (match?.params.issueKey) return <Link to={issuePage(match.params.issueKey)}>{title}</Link>;
  if (/^https?:\/\//i.test(url)) return <a href={url} target="_blank" rel="noreferrer">{title}</a>;
  return <>{title}</>;
}

export function ChatLauncher() {
  const {features}=useAiAvailability();
  const {user}=useSession();
  return features.includes('chat') && user ? <Launcher key={user.id}/> : null;
}

function Launcher() {
  const {t}=useText();
  const [open,setOpen]=useState(false);
  const [conversation,setConversation]=useState<string>();
  const launcher=useRef<HTMLButtonElement>(null);
  function close() {
    setOpen(false);
    launcher.current?.focus();
  }
  return <>
    <button ref={launcher} type="button" className="btn icon-btn" onClick={()=>setOpen(true)}
      aria-label={t('ai-chat.open')} aria-haspopup="dialog" aria-expanded={open} title={t('ai-chat.open')}>
      <Icon name="bot"/>
    </button>
    {open && <Panel conversation={conversation} onConversation={setConversation} close={close}/>}
  </>;
}

function Panel({conversation,onConversation,close}:{
  conversation?:string;onConversation:(id?:string)=>void;close:()=>void;
}) {
  const {t,locale,date}=useText();
  const title=useId();
  const dialog=useRef<HTMLDialogElement>(null);
  const promptField=useRef<HTMLTextAreaElement>(null);
  const list=useRef<HTMLDivElement>(null);
  const issue=issueKeySchema.safeParse(useMatch(issuePagePattern)?.params.issueKey);
  const project=idSchema.safeParse(useMatch('/projects/:id/*')?.params.id);
  const [history,setHistory]=useState(false);
  const [prompt,setPrompt]=useState('');
  const [version,setVersion]=useState(0);
  const [sent,setSent]=useState<AiChatTurn>();
  const task=useTask();
  const turns=usePages<AiChatRow>(conversation ?
    path+'?'+new URLSearchParams({conversationId:conversation}) : null,version,{pageSize:5});
  const recent=usePages<AiChatRow>(history?path:null,version,{pageSize:10});
  const visible=sent?.conversationId===conversation && sent && !turns.items.some(({id})=>id===sent.id)?
    [sent,...turns.items] : turns.items;
  useEffect(()=>{
    const node=dialog.current;
    node?.showModal();
    promptField.current?.focus();
    return ()=>{if (node?.open) node.close();};
  },[]);
  function select(id?:string) {
    onConversation(id);
    setHistory(false);
    setSent(undefined);
    setPrompt('');
    task.clear();
  }
  function dismiss() {
    dialog.current?.close();
    close();
  }
  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!prompt.trim() || task.busy) return;
    void task.run(async()=>{
      const turn=await send<AiChatTurn>(path,'POST',aiChatPromptSchema,{
        prompt,language:locale,conversationId:conversation,
        issueKey:issue.success?issue.data:undefined,projectId:project.success?project.data:undefined,
      });
      onConversation(turn.conversationId);
      setSent(turn);
      setPrompt('');
      setVersion(value=>value+1);
      requestAnimationFrame(()=>list.current?.scrollTo({top:list.current.scrollHeight}));
    });
  }
  return <dialog ref={dialog} className="ai-chat-dialog" aria-labelledby={title}
    onCancel={event=>{event.preventDefault();dismiss();}}>
    <div className="ai-chat-head">
      <Icon name="bot"/><h2 id={title}>{t('ai-chat.title')}</h2>
      <button className="btn" type="button" onClick={()=>select()} disabled={task.busy}>{t('ai-chat.newChat')}</button>
      <button className="btn icon-btn" type="button" onClick={()=>setHistory(value=>!value)}
        aria-label={t(history?'ai-chat.back':'ai-chat.history')} title={t(history?'ai-chat.back':'ai-chat.history')} aria-pressed={history}>
        <Icon name="clock"/>
      </button>
      <button className="btn icon-btn" type="button" onClick={dismiss} aria-label={t('ai-chat.close')} title={t('ai-chat.close')}>
        <Icon name="close"/>
      </button>
    </div>
    {history ? <div className="ai-chat-main">
      <h3>{t('ai-chat.history')}</h3>
      <Notice error={recent.error}/>
      {!recent.loaded && !recent.error && <Loading/>}
      {recent.loaded && !recent.items.length && <p className="muted">{t('ai-chat.noHistory')}</p>}
      <ol className="ai-chat-history">
        {[...new Map([...recent.items].reverse().map(row=>[row.conversationId,row])).values()].reverse().map(row=><li key={row.id}>
          <HistoryLink row={row} select={()=>select(row.conversationId)} label={date(row.createdAt)}/>
        </li>)}
      </ol>
      {recent.hasMore && <button className="btn" type="button" onClick={recent.more} disabled={recent.busy}>{t('ai-chat.more')}</button>}
    </div> : <>
      <div ref={list} className="ai-chat-main">
        {turns.hasMore && <button className="btn" type="button" onClick={turns.more} disabled={turns.busy}>{t('ai-chat.earlier')}</button>}
        <Notice error={turns.error}/>
        {conversation && !turns.error && !visible.length && <Loading/>}
        {!conversation && <div className="ai-chat-welcome">
          <Icon name="bot"/><h3>{t('ai-chat.empty')}</h3><p>{t('ai-chat.help')}</p>
        </div>}
        {visible.slice().reverse().map(row=><Turn key={row.id} id={row.id}/>)}
      </div>
      <form className="ai-chat-composer" onSubmit={submit}>
        {(issue.success || project.success) && <p className="ai-chat-context">
          {issue.success ? t('ai-chat.currentIssue',{key:issue.data}) : t('ai-chat.currentProject')}
        </p>}
        <Field label={t('ai-chat.question')}>
          <textarea ref={promptField} rows={3} value={prompt} maxLength={4000} required onChange={e=>setPrompt(e.target.value)}/>
        </Field>
        <div className="ai-chat-submit">
          <Notice error={task.error}/>
          <button className="btn primary" type="submit" disabled={task.busy || !prompt.trim()}>{t('ai-chat.send')}</button>
        </div>
      </form>
    </>}
  </dialog>;
}

function HistoryLink({row,select,label}:{row:AiChatRow;select:()=>void;label:string}) {
  const {data}=useResource<AiChatTurn>(path+'/'+row.id);
  return <button className="btn" type="button" onClick={select}>
    {data?.prompt && <span>{data.prompt}</span>}<time dateTime={row.createdAt}>{label}</time>
  </button>;
}

function Turn({id}:{id:string}) {
  const {t,date,number}=useText();
  const request=useResource<AiChatTurn>(path+'/'+id,poll);
  const decision=useTask();
  const turn=request.data;
  const reply=turn?.job.output?.feature==='chat'?turn.job.output:null;
  return <article className="ai-chat-turn">
    {turn?.prompt && <div className="ai-chat-question">
      <div><strong>{t('ai-chat.question')}</strong><time dateTime={turn.createdAt}>{date(turn.createdAt)}</time></div>
      <p>{turn.prompt}</p>
    </div>}
    <AiJobStatus busy={!request.error && (!turn || ['queued','running'].includes(turn.job.status))}
      error={request.error??turn?.job.error??undefined}/>
    {reply && <section className="ai-chat-answer">
      <strong>{t('ai-chat.reply')}</strong><p>{reply.text}</p>
      {!!reply.sources.length && <details>
        <summary>{t('ai-chat.sourceCount',{count:number(reply.sources.length)})}</summary>
        <ul>{reply.sources.map(source=><li key={source.source+':'+source.id}>
          <SourceLink url={source.url} title={source.title}/>
          {source.detail && <small>{source.detail}</small>}
        </li>)}</ul>
      </details>}
      {reply.action && !turn?.decision && <Proposal action={reply.action} busy={decision.busy}
        decide={value=>void decision.run(async()=>{
          await send<AiChatTurn>(path+'/'+id+'/decision','POST',aiChatDecisionSchema,{decision:value});
          request.refresh();
        })}/>}
      <Notice error={decision.error}/>
    </section>}
    {turn?.decision && <div className="ai-chat-result" role="status">
      {t(turn.decision==='confirm'?'ai-chat.done':'ai-chat.rejected')}
      {turn.resultKeys.map(key=><Link key={key} to={issuePage(key)}>{key}</Link>)}
    </div>}
  </article>;
}

function Proposal({action,decide,busy}:{
  action:AiChatAction;decide:(value:'confirm'|'reject')=>void;busy:boolean;
}) {
  const {t}=useText();
  const {user}=useSession();
  const {proposal,targetLabel}=action;
  return <div className="ai-chat-proposal">
    <h3>{t('ai-chat.review')}</h3>
    <strong>{t(`ai-chat.proposal.${proposal.type}`)}</strong>
    <div>{'issueKey' in proposal && <Link to={issuePage(proposal.issueKey)}>{proposal.issueKey}</Link>} {targetLabel}</div>
    {'title' in proposal && <p>{proposal.title}</p>}
    {'description' in proposal && <p>{proposal.description}</p>}
    {'body' in proposal && <p>{proposal.body}</p>}
    {user?.actions?.includes('ai-chat.review') && <div className="ai-chat-review-actions">
      <button type="button" className="btn primary" disabled={busy} onClick={()=>decide('confirm')}>{t('ai-chat.accept')}</button>
      <button type="button" className="btn" disabled={busy} onClick={()=>decide('reject')}>{t('ai-chat.reject')}</button>
    </div>}
  </div>;
}
