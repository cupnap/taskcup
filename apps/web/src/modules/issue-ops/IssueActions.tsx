import {autoUpdate, computePosition, offset, shift} from '@floating-ui/dom';
import {useEffect, useId, useLayoutEffect, useRef, useState} from 'react';
import {Link} from 'react-router-dom';
import type {Issue} from '@taskcup/shared';
import {command} from '../../client';
import {useText, type MessageKey} from '../../i18n';
import {useSession} from '../../session';
import {Notice} from '../../ui/components';
import {useTask} from '../../ui/hooks';
import {Icon, type IconName} from '../../ui/icon';
import {issuePath} from '../issues/api';
import {openIssueCreator} from '../issues/Toolbar';
import {useKeyboardCommand} from '../keyboard/commands';
import {copyIssueText, issueLink, restoreIssue, statePage} from './api';
import {CloneIssueDialog, ShareIssueDialog, SplitIssueDialog} from './CreateDialogs';
import {ConfirmIssueOperation} from './Dialogs';
import {IssuePlacementDialog} from './PlacementDialog';

type Operation = 'archive' | 'restore' | 'clone' | 'split' | 'share' | 'move' | 'changeType' | 'convertToSubtask' | 'convertToIssue';
type IssueAction = {label: MessageKey; icon: IconName; keys?: string; run: () => void};

function IssueActionCommand({action}: {action: IssueAction}) {
  const {t} = useText();
  useKeyboardCommand({id: action.label, label: t(action.label), keys: action.keys, group: 'issue', run: action.run});
  return null;
}

export function IssueActions({issue, canRestore, changed, archived}: {
  issue: Issue;
  canRestore: boolean;
  changed: (issue: Issue) => void;
  archived: () => void;
}) {
  const {t} = useText();
  const {user} = useSession();
  const [open, setOpen] = useState(false);
  const [operation, setOperation] = useState<Operation>();
  const [success, setSuccess] = useState<MessageKey>();
  const task = useTask();
  const wrapper = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const restoreTrigger = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const id = useId();
  const actions: readonly string[] = issue.actions;
  const active = !issue.archived && !issue.archivedAt;
  const allowed = (name: string) => active && actions.includes(name);
  const canEmail = allowed('issue-ops.share') && !!user && !user.anonymous;

  useEffect(() => {
    if (!open) return;
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !wrapper.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener('pointerdown',dismiss);
    return () => document.removeEventListener('pointerdown',dismiss);
  }, [open]);

  useLayoutEffect(() => {
    const anchor = trigger.current;
    const popup = menu.current;
    if (!open || !anchor || !popup) return;
    return autoUpdate(anchor, popup, () => {
      void computePosition(anchor, popup, {placement:'bottom-start', middleware:[offset(6), shift({padding:12})]})
        .then(({x, y}) => Object.assign(popup.style, {left:x+'px', top:y+'px'}));
    });
  },[open]);

  function copy(value: string, result: MessageKey) {
    setOpen(false);
    trigger.current?.focus();
    setSuccess(undefined);
    void task.run(() => copyIssueText(value),result);
  }
  function choose(next: Operation, source = trigger.current) {
    setOpen(false);
    setSuccess(undefined);
    task.clear();
    opener.current = source;
    source?.focus();
    setOperation(next);
  }
  function close() {
    setOperation(undefined);
    window.requestAnimationFrame(() => (opener.current?.isConnected ? opener.current : trigger.current)?.focus());
  }
  const restore = () => choose('restore', restoreTrigger.current);
  const groups: {key: string; actions: (IssueAction | false)[]}[] = [
    {key: 'copy', actions: [
      {label: 'issue-ops.copyKey', icon: 'key', run: () => copy(issue.key, 'issue-ops.copiedKey')},
      {label: 'issue-ops.copyLink', icon: 'link', run: () => copy(issueLink(issue.key), 'issue-ops.copiedLink')},
      {label: 'issue-ops.share', icon: 'mail', keys: 's', run: () => choose('share')},
    ]},
    {key: 'create', actions: [
      allowed('issue-ops.clone') && {label: 'issue-ops.clone', icon: 'copy', run: () => choose('clone')},
      allowed('issue-ops.split') && {label: 'issue-ops.split', icon: 'nodes', run: () => choose('split')},
      allowed('issue-ops.linked-create') && {label: 'issue-ops.linked', icon: 'plus', run: () => {
        setOpen(false);
        trigger.current?.focus();
        openIssueCreator({projectId: issue.projectId, linked: issue});
      }},
    ]},
    {key: 'move', actions: [
      allowed('issue.edit') && {label: 'issue-ops.changeType', icon: 'fields', run: () => choose('changeType')},
      allowed('issue.edit') && !issue.type.epic && {
        label: issue.type.subtask ? 'issue-ops.convertToIssue' : 'issue-ops.convertToSubtask', icon: 'layers',
        run: () => choose(issue.type.subtask ? 'convertToIssue' : 'convertToSubtask'),
      },
      allowed('issue-ops.move') && {label: 'issue-ops.move', icon: 'arrow', run: () => choose('move')},
    ]},
    {key: 'archive', actions: [
      allowed('issue-ops.archive') && !issue.type.subtask && {label: 'issue-ops.archive', icon: 'archive', run: () => choose('archive')},
    ]},
  ];
  useKeyboardCommand(issue.archivedAt && canRestore
    ? {id: 'restore-issue', label: t('issue-ops.restore'), group: 'issue', run: restore} : undefined);

  return <div className="ops-card-actions">
    {groups.flatMap(({actions}) => actions).map(action => action && <IssueActionCommand key={action.label} action={action}/>)}
    <div className="ops-menu" ref={wrapper} onBlur={event => {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
    }} onKeyDown={event => {
      if (event.key === 'Escape' && open) {
        event.stopPropagation();
        event.preventDefault();
        trigger.current?.focus();
        setOpen(false);
      }
    }}>
      <button ref={trigger} type="button" className="btn issue-small-button ops-menu-trigger"
        aria-expanded={open} aria-controls={open ? id : undefined} aria-label={t('issue-ops.actions')}
        onClick={() => setOpen(value => !value)}>
        <Icon name="dots"/>
      </button>
      {open && <div ref={menu} id={id} className="ops-action-list" role="group" aria-label={t('issue-ops.actions')}>
        {groups.map(({key, actions}) => actions.some(Boolean) && <div key={key}>
          {actions.map(action => action && <button type="button" key={action.label} onClick={action.run}>
            <Icon name={action.icon}/>{t(action.label)}
          </button>)}
        </div>)}
      </div>}
    </div>
    {(task.error || task.success || success) && <Notice error={task.error} success={success ?? task.success}/>}
    {issue.archivedAt && <div className="ops-archive-banner" role="status">
      <Icon name="archive"/>
      <div><strong>{t('issue-ops.archived')}</strong><p>{t('issue-ops.archivedDescription')}</p></div>
      <div className="issue-actions">
        <Link className="btn issue-small-button" to={statePage(issue.projectId,'archive')}>{t('issue-ops.archiveTitle')}</Link>
        {canRestore && <button ref={restoreTrigger} type="button" className="btn primary issue-small-button" onClick={restore}>
          {t('issue-ops.restore')}
        </button>}
      </div>
    </div>}
    {operation === 'archive' && <ConfirmIssueOperation title={t('issue-ops.archive')}
      prompt={t('issue-ops.archivePrompt',{key:issue.key})} detail={t('issue-ops.archiveDetails')}
      close={close} save={async () => {await command(issuePath(issue.key) + '/archive'); archived();}}/>}
    {operation === 'restore' && <ConfirmIssueOperation title={t('issue-ops.restore')}
      prompt={t('issue-ops.restorePrompt',{key:issue.key})}
      detail={t(issue.type.subtask ? 'issue-ops.restoreParentDetails' : 'issue-ops.restoreDetails')} close={close}
      save={async () => {await restoreIssue(issue.key,'archive'); changed(issue); setSuccess('issue-ops.restored');}}/>}
    {operation === 'clone' && <CloneIssueDialog issue={issue} close={close} created={changed}/>}
    {operation === 'split' && <SplitIssueDialog issue={issue} close={close} created={changed}/>}
    {operation === 'share' && <ShareIssueDialog issue={issue} close={close} allowEmail={canEmail} sent={() => setSuccess('issue-ops.shareSent')}/>}
    {(operation === 'move' || operation === 'changeType' || operation === 'convertToIssue' || operation === 'convertToSubtask') &&
      <IssuePlacementDialog issue={issue} mode={operation} close={close} changed={changed}/>}
  </div>;
}
