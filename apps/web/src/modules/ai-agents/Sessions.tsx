import {useState} from 'react';
import {Link, useParams, useSearchParams} from 'react-router-dom';
import {agentSessionStateSchema, agentSessionUpdateSchema, idSchema,
  type AgentSession, type AgentSessionState, type AgentSessionSummary, type AgentSessionUpdate, type Page} from '@taskcup/shared';
import {RequestError, send} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Badge, EmptyState, Field, Loading, Notice, Title} from '../../ui/components';
import {usePages, useResource, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {issuePage} from '../issues/api';
import {IssueDialog} from '../issues/common';
import {HeaderContextSlot, WorkspaceBreadcrumbs} from '../workspace/header-context';
import {agentSessionsApi, agentSessionsPage} from './paths';

const terminal = new Set<AgentSessionState>(['succeeded', 'failed', 'cancelled']);
const detailsPolling = {interval: 2500, until: (session?: AgentSession) => !session || terminal.has(session.state)};
export const agentSessionListPolling = {interval: 2500,
  until: (page?: Page<AgentSessionSummary>) => !page || page.items.every(session => terminal.has(session.state))};

export function AgentSessionStatus({state}: {state: AgentSessionState}) {
  const {t} = useText();
  return <Badge text={t(`ai-agents.state.${state}`)}
    variant={state === 'succeeded' ? 'live' : 'agent-state agent-state-' + state}/>;
}

export function AgentWork() {
  const {t} = useText();
  const {user} = useSession();
  const {agentSessionId} = useParams();
  const allowed = user?.actions?.includes('ai-agents.sessions');
  return <section className="agent-page">
    <HeaderContextSlot><WorkspaceBreadcrumbs section="ai-agents.yourWork"/></HeaderContextSlot>
    <Title title={t('ai-agents.sessions')}>
      {allowed && agentSessionId && <Link className="btn" to={agentSessionsPage}>{t('ai-agents.back')}</Link>}
    </Title>
    {allowed ? agentSessionId ? <Session key={agentSessionId} id={agentSessionId}/> : <SessionList/> : <Notice error="FORBIDDEN"/>}
  </section>;
}

function SessionList() {
  const {t, date, errorText} = useText();
  const [params, setParams] = useSearchParams();
  const parsed = agentSessionStateSchema.safeParse(params.get('state'));
  const filter = parsed.success ? parsed.data : '';
  const [version, setVersion] = useState(0);
  const path = agentSessionsApi + (filter ? '?' + new URLSearchParams({state: filter}).toString() : '');
  const sessions = usePages<AgentSessionSummary>(path, version, {polling: agentSessionListPolling});
  return <>
    <div className="agent-filters">
      <Field label={t('ai-agents.filter')}>
        <select value={filter} onChange={event => {
          const change = new URLSearchParams(params);
          if (event.target.value) change.set('state', event.target.value);
          else change.delete('state');
          setParams(change, {replace: true});
        }}>
          <option value="">{t('ai-agents.filterAny')}</option>
          {agentSessionStateSchema.options.map(state => <option value={state} key={state}>
            {t(`ai-agents.state.${state}`)}
          </option>)}
        </select>
      </Field>
      <button className="btn" type="button" onClick={() => setVersion(n => n + 1)} disabled={sessions.busy}>
        <Icon name="sync"/>{t('ai-agents.refresh')}
      </button>
    </div>
    <Notice error={sessions.error}/>
    {!sessions.loaded && !sessions.error && <Loading/>}
    {sessions.loaded && !sessions.items.length && (filter
      ? <p className="muted" role="status">{t('ai-agents.filterEmpty')}</p>
      : <EmptyState icon="bot" title={t('ai-agents.sessionsEmpty')} hint={t('ai-agents.sessionsEmptyHint')}/>)}
    {sessions.items.length > 0 && <ul className="panel agent-records">
      {sessions.items.map(session => <li className="agent-record" key={session.id}>
        <span className="agent-mark" aria-hidden="true"><Icon name="bot"/></span>
        <div className="agent-record-body">
          <h2><Link to={agentSessionsPage + '/' + session.id}>{session.issueTitle}</Link></h2>
          <div className="agent-record-metadata">
            <code>{session.issueKey}</code>
            <span>{session.agentName}</span>
          </div>
          {session.error && <p className="agent-session-error">{errorText(session.error)}</p>}
        </div>
        <div className="agent-record-tools">
          <AgentSessionStatus state={session.state}/>
          <time dateTime={session.updatedAt}>{date(session.updatedAt)}</time>
        </div>
      </li>)}
    </ul>}
    {sessions.hasMore && <button className="btn agent-self-start" type="button" disabled={sessions.busy} onClick={sessions.more}>
      {t('workspace.more')}
    </button>}
  </>;
}

function Session({id}: {id: string}) {
  const {t, date} = useText();
  const path = idSchema.safeParse(id).success ? agentSessionsApi + '/' + id : null;
  const resource = useResource<AgentSession>(path, detailsPolling);
  const [confirmation, setConfirmation] = useState(false);
  const [draft, setDraft] = useState('');
  const task = useTask();
  const session = resource.data;
  if (!path) return <Notice error="NOT_FOUND"/>;
  if (resource.error) return <>
    <Notice error={resource.error}/>
    <button className="btn agent-self-start" type="button" onClick={resource.refresh}>{t('ai-agents.retry')}</button>
  </>;
  if (!session) return <Loading/>;

  function update(input: AgentSessionUpdate, complete: () => void) {
    if (!path || task.busy) return;
    void task.run(async () => {
      try {
        await send(path, 'PATCH', agentSessionUpdateSchema, input);
        complete();
        resource.refresh();
      } catch (error) {
        if (error instanceof RequestError && error.status === 409) resource.refresh();
        throw error;
      }
    });
  }
  return <div className="agent-session">
    <div className="panel agent-session-overview">
      <div className="agent-record-body">
        <Link to={issuePage(session.issueKey)} className="agent-issue-key"><code>{session.issueKey}</code></Link>
        <h2>{session.issueTitle}</h2>
        <div className="agent-record-metadata">
          <span><Icon name="bot"/>{session.agentName}</span>
          <time dateTime={session.updatedAt}>{date(session.updatedAt)}</time>
        </div>
      </div>
      <span role="status"><AgentSessionStatus state={session.state}/></span>
    </div>
    <Notice error={session.error}/>
    <section className="panel agent-transcript">
      <h2>{t('ai-agents.transcript')}</h2>
      <ol className="agent-messages">
        {session.messages.map((message, index) => <li key={index} className="agent-message" data-role={message.role}>
          <div className="agent-record-metadata">
            <strong>{message.role === 'user' ? t('ai-agents.userMessage') : session.agentName}</strong>
            <time dateTime={message.createdAt}>{date(message.createdAt)}</time>
          </div>
          <div className="agent-message-text">{message.text}</div>
        </li>)}
      </ol>
      {session.state === 'waiting' && <form className="stack agent-reply" onSubmit={event => {
        event.preventDefault();
        update({operation: 'reply', version: session.version, text: draft}, () => setDraft(''));
      }}>
        <Field label={t('ai-agents.reply')}>
          <textarea rows={3} maxLength={12000} required value={draft} onChange={event => setDraft(event.target.value)}
            disabled={task.busy}/>
        </Field>
        <button className="btn primary agent-self-start" type="submit" disabled={task.busy || !draft.trim()}>
          {t('ai-agents.sendReply')}
        </button>
      </form>}
    </section>
    <Notice error={!confirmation ? task.error : undefined}/>
    {!terminal.has(session.state) && <div className="button-row">
      <button className="text-btn danger" type="button" onClick={() => {task.clear(); setConfirmation(true);}} disabled={task.busy}>
        {t('ai-agents.cancel')}
      </button>
    </div>}
    {confirmation && <IssueDialog title={t('ai-agents.cancel')} close={() => {if (!task.busy) setConfirmation(false);}}>
      <div className="stack agent-form">
        <p>{t('ai-agents.cancelConfirmation')}</p>
        <Notice error={task.error}/>
        <div className="button-row agent-dialog-actions">
          <button className="btn" type="button" data-initial-focus disabled={task.busy} onClick={() => setConfirmation(false)}>
            {t('workspace.cancel')}
          </button>
          <button className="btn agent-danger" type="button" disabled={task.busy || terminal.has(session.state)}
            onClick={() => update({operation: 'cancel', version: session.version}, () => setConfirmation(false))}>
            {t('ai-agents.cancel')}
          </button>
        </div>
      </div>
    </IssueDialog>}
  </div>;
}
