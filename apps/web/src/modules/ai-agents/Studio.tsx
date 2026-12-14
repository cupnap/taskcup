import {useLayoutEffect, useRef, useState} from 'react';
import {Link, useOutletContext} from 'react-router-dom';
import {agentProfileDeleteSchema, type AgentProfile, type AgentStudio, type Project} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Badge, EmptyState, Loading, Notice} from '../../ui/components';
import {usePages, useResource, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {IssueDialog} from '../issues/common';
import {StudioForm} from './StudioForm';

export function ProjectStudio() {
  const {base, project} = useOutletContext<{base: string; project: Project}>();
  return <Studio key={project.id} base={base} project={project}/>;
}

function Studio({base, project}: {base: string; project: Project}) {
  const {t} = useText();
  const {user} = useSession();
  const [dialog, setDialog] = useState<'create' | AgentProfile>();
  const [removing, setRemoving] = useState<AgentProfile>();
  const create = useRef<HTMLButtonElement>(null);
  const restoreCreateFocus = useRef(false);
  const [generation, setGeneration] = useState(0);
  const path = base + '/agents';
  const profiles = usePages<AgentProfile>(path, generation);
  const manager = (project.readActions ?? project.actions).includes('ai-agents.manage');
  const editable = !project.archived && project.actions.includes('ai-agents.manage');
  useLayoutEffect(() => {
    if (!removing && restoreCreateFocus.current) {
      restoreCreateFocus.current = false;
      create.current?.focus();
    }
  }, [removing]);
  return <section className="agent-page">
    <div className="page-heading">
      <h2>{t('ai-agents.projectTitle')}</h2>
      {editable && <button ref={create} className="btn primary" type="button" onClick={() => setDialog('create')}>
        <Icon name="plus"/>{t('ai-agents.create')}
      </button>}
    </div>
    <p className="muted">{t('ai-agents.instructionsPublic')}</p>
    <Notice error={profiles.error}/>
    {profiles.error && <button className="btn agent-self-start" type="button" onClick={() => setGeneration(n => n + 1)}>
      {t('ai-agents.retry')}
    </button>}
    {!profiles.loaded && !profiles.error && <Loading/>}
    {profiles.loaded && !profiles.items.length && <EmptyState icon="bot" title={t('ai-agents.profileEmpty')}
      hint={t(editable ? 'ai-agents.profileEmptyHint' : 'ai-agents.noAgents')}/>}
    {profiles.items.length > 0 && <ul className="panel agent-records">
      {profiles.items.map(agent => <li key={agent.id} className="agent-record agent-profile">
        <span className="agent-mark" aria-hidden="true"><Icon name="bot"/></span>
        <div className="agent-record-body">
          <h3>{agent.name}</h3>
          {agent.description && <p>{agent.description}</p>}
          <p className="muted">{t(agent.execution==='builtIn'?'ai-agents.executionBuiltIn':'ai-agents.executionExternal')}</p>
          <details>
            <summary>{t('ai-agents.instructions')}</summary>
            <p className="agent-public-instructions">{agent.instructions}</p>
          </details>
          {manager && <details>
            <summary>{t('ai-agents.connect')}</summary>
            <div className="agent-setup">
              <p>{t(agent.execution==='builtIn'?'ai-agents.builtInHelp':'ai-agents.connectHelp')}</p>
              <dl>
                <dt>{t('ai-agents.accountId')}</dt>
                <dd><code>{agent.accountId}</code></dd>
              </dl>
              <div className="button-row">
                {(project.readActions ?? project.actions).includes('project.members.view') &&
                  <Link to={base + '/settings/members'}>{t('ai-agents.members')}</Link>}
                {user?.actions?.includes('tokens.accounts') &&
                  <Link to="/admin/service-accounts">{t('ai-agents.accounts')}</Link>}
              </div>
            </div>
          </details>}
        </div>
        <div className="agent-record-tools">
          <Badge text={t(agent.enabled ? 'ai-agents.profileActive' : 'ai-agents.profileInactive')}
            variant={agent.enabled ? 'live' : 'neutral'}/>
          {editable && <>
            <button className="btn" type="button" onClick={() => setDialog(agent)}
              aria-label={t('ai-agents.editNamed', {name: agent.name})}>{t('ai-agents.edit')}</button>
            <button className="btn agent-delete-trigger" type="button" onClick={() => setRemoving(agent)}
              aria-label={t('ai-agents.deleteNamed', {name: agent.name})}>{t('ai-agents.delete')}</button>
          </>}
        </div>
      </li>)}
    </ul>}
    {profiles.hasMore && <button className="btn agent-self-start" type="button" disabled={profiles.busy} onClick={profiles.more}>
      {t('workspace.more')}
    </button>}
    {editable && dialog && <StudioDialog key={dialog === 'create' ? dialog : dialog.id} path={path}
      id={dialog === 'create' ? undefined : dialog.id}
      close={() => setDialog(undefined)} saved={() => {setDialog(undefined); setGeneration(n => n + 1);}}/>}
    {editable && removing && <DeleteAgent path={path} agent={removing} close={refresh => {
      restoreCreateFocus.current = refresh;
      setRemoving(undefined);
      if (refresh) setGeneration(n => n + 1);
    }}/>}
  </section>;
}

function DeleteAgent({path, agent, close}: {path: string; agent: AgentProfile; close: (refresh: boolean) => void}) {
  const {t} = useText();
  const task = useTask();
  const changed = task.error === 'CONFLICT' || task.error === 'NOT_FOUND';
  const dismiss = () => {if (!task.busy) close(changed);};
  return <IssueDialog title={t('ai-agents.deleteTitle')} close={dismiss}>
    <div className="stack agent-form">
      <p>{t('ai-agents.deleteConfirmation', {name: agent.name})}</p>
      <Notice error={task.error}/>
      <div className="button-row agent-dialog-actions">
        <button className="btn" type="button" data-initial-focus disabled={task.busy} onClick={dismiss}>
          {t('workspace.cancel')}
        </button>
        <button className="btn agent-danger" type="button" disabled={task.busy || changed} onClick={() => void task.run(async () => {
          await send(path + '/' + agent.id, 'DELETE', agentProfileDeleteSchema, {version: agent.version});
          close(true);
        })}>{t('ai-agents.delete')}</button>
      </div>
    </div>
  </IssueDialog>;
}

function StudioDialog({id, path, close, saved}: {id?: string; path: string; close: () => void; saved: () => void}) {
  const {t} = useText();
  const resource = useResource<AgentStudio>(id ? path + '/' + id : null);
  const task = useTask();
  const dismiss = () => {if (!task.busy) close();};
  return <IssueDialog title={t(id ? 'ai-agents.edit' : 'ai-agents.create')} close={dismiss}>
    <Notice error={resource.error}/>
    {resource.error && <button className="btn" type="button" onClick={resource.refresh}>{t('ai-agents.retry')}</button>}
    {id && !resource.data && !resource.error && <Loading/>}
    {(!id || resource.data) && <StudioForm initial={resource.data} path={path} task={task} dismiss={dismiss} saved={saved}/>}
  </IssueDialog>;
}
