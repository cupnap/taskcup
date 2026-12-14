import {useState} from 'react';
import {Link, useNavigate} from 'react-router-dom';
import {agentSessionInputSchema, type AgentSession, type AgentSessionSummary, type Issue} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {useProjectEvents} from '../../realtime';
import {useSession} from '../../session';
import {Field, Notice} from '../../ui/components';
import {usePages, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {IssueDialog} from '../issues/common';
import {AgentPicker} from './AgentPicker';
import {agentSessionsApi, agentSessionsPage} from './paths';
import {AgentSessionStatus, agentSessionListPolling} from './Sessions';

export function IssueAgentAction({issue}: {issue: Issue}) {
  const {t} = useText();
  const {user} = useSession();
  const [open, setOpen] = useState(false);
  const canAssign = !issue.archived && issue.actions.includes('ai-agents.start');
  return <>
    {canAssign && <button className="btn issue-small-button" type="button" onClick={() => setOpen(true)}>
      <Icon name="bot"/>{t('ai-agents.assign')}
    </button>}
    {canAssign && open && <Assignment key={issue.id} issue={issue} close={() => setOpen(false)}/>}
    {user?.actions?.includes('ai-agents.sessions') && <IssueSessions key={user.id + '/' + issue.id} issue={issue} viewerId={user.id}/>}
  </>;
}

function IssueSessions({issue, viewerId}: {issue: Issue; viewerId: string}) {
  const {t, date, errorText} = useText();
  const [version, setVersion] = useState(0);
  const path = agentSessionsApi + '?' + new URLSearchParams({issueId: issue.id});
  const sessions = usePages<AgentSessionSummary>(path, version, {polling: agentSessionListPolling, backgroundFirstPage: true, pageSize: 5});
  const refresh = () => setVersion(value => value + 1);
  useProjectEvents(issue.projectId, event => {
    if (event.type === 'ai-agents.profile.changed') refresh();
    if (!('issueId' in event.payload) || event.payload.issueId !== issue.id) return;
    if (event.type === 'ai-agents.session.started' || event.type === 'issue.comment.edited' || event.type === 'issue.comment.deleted' ||
        (event.type === 'issue.commented' && event.payload.actorId === viewerId && event.payload.mentionIds?.length)) refresh();
  }, refresh);
  const latest = sessions.items[0];
  if (!latest) return null;
  return <details className="agent-issue-sessions">
    <summary>
      <span>{t('ai-agents.sessions')}</span>
      <span className="agent-issue-state" role="status">
        <AgentSessionStatus state={latest.state}/>
        {latest.error && <span className="agent-session-error">{errorText(latest.error)}</span>}
      </span>
    </summary>
    <ul className="agent-records">
      {sessions.items.map((session, index) => <li key={session.id} className="agent-issue-session">
        <Link to={agentSessionsPage + '/' + session.id}>{session.agentName}</Link>
        <time dateTime={session.updatedAt}>{date(session.updatedAt)}</time>
        <AgentSessionStatus state={session.state}/>
        {index > 0 && session.error && <span className="agent-session-error">{errorText(session.error)}</span>}
      </li>)}
    </ul>
    <Notice error={sessions.error}/>
    {sessions.hasMore && <button className="btn issue-small-button" type="button" disabled={sessions.busy} onClick={sessions.more}>
      {t('workspace.more')}
    </button>}
  </details>;
}

function Assignment({issue, close}: {issue: Issue; close: () => void}) {
  const {t} = useText();
  const navigate = useNavigate();
  const task = useTask();
  const [agent, setAgent] = useState('');
  const dismiss = () => {if (!task.busy) close();};
  return <IssueDialog title={t('ai-agents.assign')} close={dismiss}>
    <form className="stack agent-form" onSubmit={event => {
      event.preventDefault();
      if (task.busy || !agent) return;
      const prompt = new FormData(event.currentTarget).get('prompt');
      void task.run(async () => {
        const session = await send<AgentSession>('/projects/' + issue.projectId + '/agents/' + agent + '/sessions',
          'POST', agentSessionInputSchema, {issueId: issue.id, prompt});
        close();
        void navigate(agentSessionsPage + '/' + session.id);
      });
    }}>
      <div className="agent-issue-context"><code>{issue.key}</code><span>{issue.title}</span></div>
      <AgentPicker projectId={issue.projectId} value={agent} onChange={setAgent} disabled={task.busy} initialFocus/>
      <Field label={t('ai-agents.prompt')} hint="ai-agents.promptHint">
        <textarea name="prompt" rows={5} maxLength={12000} required disabled={task.busy}/>
      </Field>
      {task.error === 'NOT_FOUND'
        ? <p className="notice error" role="alert">{t('ai-agents.unavailable')}</p>
        : <Notice error={task.error}/>}
      <div className="button-row agent-dialog-actions">
        <button className="btn" type="button" disabled={task.busy} onClick={dismiss}>{t('workspace.cancel')}</button>
        <button className="btn primary" type="submit" disabled={task.busy || !agent}>{t('ai-agents.start')}</button>
      </div>
    </form>
  </IssueDialog>;
}
