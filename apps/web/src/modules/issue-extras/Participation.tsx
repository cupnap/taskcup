import {useSiteFeature} from '../admin-settings/presentation';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { Issue, IssuePerson, IssueVotes } from '@taskcup/shared';
import { command, get } from '../../client';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Avatar, Field, Input, Loading, Notice } from '../../ui/components';
import { usePages, useResource, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { useKeyboardCommand } from '../keyboard/commands';
import { issueFormText, issuePath, useDelayed } from '../issues/api';
import { IssueDialog, More } from '../issues/common';
import { MentionEditor } from '../issues/MentionEditor';
import { FlagIndicator, isFlagged } from './values';

type ParticipationProps = {issue: Issue; version: number; refresh: () => void};

export function IssueVote({issue, version, refresh}: ParticipationProps) {
  const {t, number} = useText();
  const {user} = useSession();
  const [opened, setOpened] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const path = issuePath(issue.key) + '/votes';
  const result = useResource<IssueVotes>(path);
  const sync = result.refresh;
  const seenVersion = useRef(version);
  useEffect(() => {
    if (seenVersion.current === version) return;
    seenVersion.current = version;
    sync();
  }, [version, sync]);
  const task = useTask();
  const votes = result.data;
  const canView = issue.actions.includes('issue-extras.watchers.view');
  const own = issue.authorId === user?.id;
  const votingClosed = issue.resolvedAt !== null || !!issue.resolution;
  const closedHint = useId();
  const votingEnabled = useSiteFeature('voting');
  const canVote = !!votes && (votingEnabled || votes.voted) && (!own || votes.voted) && issue.actions.includes('issue-extras.vote') && !issue.archived;
  const label = t(votes?.voted ? 'issue-extras.unvote' : 'issue-extras.vote');
  function toggleVote() {
    if (!votes) return;
    void task.run(async () => {
      await command<IssueVotes>(path, votes.voted ? 'DELETE' : 'PUT');
      refresh();
    });
  }
  useKeyboardCommand(canVote && !task.busy && !votingClosed ? {
    id: 'vote-issue', label, group: 'issue', run: toggleVote,
  } : undefined);
  function close() {
    setOpened(false);
    requestAnimationFrame(() => trigger.current?.focus());
  }
  return (
    <>
      <div className="issue-extras-action-group">
        {canVote && (
          <button className="btn issue-small-button" type="button" aria-pressed={votes.voted}
            disabled={task.busy || votingClosed}
            aria-describedby={votingClosed ? closedHint : undefined}
            onClick={toggleVote}>
            {label}
          </button>
        )}
        {votes && (canView ? (
          <button className="btn issue-small-button" type="button" ref={trigger} onClick={() => setOpened(true)}>
            {t('issue-extras.showVotes', {count: number(votes.count)})}
          </button>
        ) : (
          <span className="issue-muted">{t('issue-extras.showVotes', {count: number(votes.count)})}</span>
        ))}
      </div>
      {canVote && votingClosed && <span id={closedHint} className="issue-muted">
        {t('issue-extras.error.ISSUE_VOTING_CLOSED')}
      </span>}
      {(task.error || result.error) && <Notice error={task.error ?? result.error} />}
      {opened && votes && canView && <IssueDialog title={t('issue-extras.voters')} close={close}>
        <Voters key={version} path={path} firstPage={votes} />
      </IssueDialog>}
    </>
  );
}

function Voters({path, firstPage}: {path: string; firstPage: IssueVotes}) {
  const {t} = useText();
  const [more, setMore] = useState<{voters: IssuePerson[]; nextCursor?: string | null}>();
  const task = useTask();
  const next = more ? more.nextCursor : firstPage.nextCursor;
  const voters = [...new Map([...firstPage.voters, ...(more?.voters ?? [])].map((person) => [person.id, person])).values()];
  return (
    <div className="issue-extras-dialog-content">
      {voters.length ? <ul className="issue-extras-people">
        {voters.map((person) => <li key={person.id}><Person person={person} /></li>)}
      </ul> : <p className="issue-muted">{t('issue-extras.noVotes')}</p>}
      {next && <More busy={task.busy} more={() => {
        void task.run(async () => {
          const page = await get<IssueVotes>(path + '?' + new URLSearchParams({cursor: next, limit: '50'}));
          setMore((current) => ({voters: [...(current?.voters ?? []), ...page.voters], nextCursor: page.nextCursor}));
        });
      }} />}
      <Notice error={task.error} />
    </div>
  );
}

export function IssueWatcherList({issue, version, refresh}: ParticipationProps) {
  const {t} = useText();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const view = issue.actions.includes('issue-extras.watchers.view');
  const watchingEnabled = useSiteFeature('watching');
  const manage = !issue.archived && issue.actions.includes('issue-extras.watchers.manage');
  if (!view && !manage) return null;
  function close() {
    setOpen(false);
    requestAnimationFrame(() => trigger.current?.focus());
  }
  return (
    <>
      <button type="button" className="btn issue-small-button" ref={trigger} title={t('issue-extras.watchList')}
        aria-label={t('issue-extras.watchList')} onClick={() => setOpen(true)}>
        <Icon name="users" />
      </button>
      {open && <IssueDialog title={t('issue-extras.watchList')} close={close}>
        <Watchers issue={issue} version={version} refresh={refresh} canView={view} canManage={manage} canAdd={manage && watchingEnabled} />
      </IssueDialog>}
    </>
  );
}

function Watchers({issue, version, refresh, canView, canManage, canAdd}: ParticipationProps & {canView: boolean; canManage: boolean; canAdd: boolean}) {
  const {t} = useText();
  const path = issuePath(issue.key) + '/watchers';
  const watchers = usePages<IssuePerson>(canView ? path + '/members' : null, version);
  const task = useTask();
  const [search, setSearch] = useState('');
  const query = useDelayed(search.trim());
  const candidatesPath = issuePath(issue.key) + '/mentions' + (query ? '?' + new URLSearchParams({q: query}) : '');
  const members = usePages<IssuePerson>(canAdd ? candidatesPath : null);
  const selected = useRef<HTMLSelectElement>(null);
  const ids = new Set(watchers.items.map(({id}) => id));
  const candidates = members.items.filter(({id}) => !ids.has(id));
  const options = candidates.length > 0;
  function change(userId: string, method: 'PUT' | 'DELETE') {
    if (!userId || task.busy) return;
    void task.run(async () => {
      await command(path + '/' + encodeURIComponent(userId), method);
      if (selected.current) selected.current.value = '';
      refresh();
    });
  }
  return (
    <div className="issue-extras-dialog-content">
      {canView && !watchers.loaded && !watchers.error && <Loading />}
      <Notice error={watchers.error ?? task.error} />
      {watchers.loaded && !watchers.items.length && <p className="issue-muted">{t('issue-extras.noWatchers')}</p>}
      {watchers.items.length > 0 && <ul className="issue-extras-people">
        {watchers.items.map((person) => <li key={person.id}>
          <Person person={person} />
          {canManage && <button type="button" className="icon-btn" disabled={task.busy}
            aria-label={t('issue-extras.removeWatcher', {name: person.name})}
            onClick={() => change(person.id, 'DELETE')}><Icon name="close" /></button>}
        </li>)}
      </ul>}
      {watchers.hasMore && <More busy={watchers.busy} more={watchers.more} />}
      {canAdd && <form className="issue-extras-form" onSubmit={(event) => {
        event.preventDefault();
        change(issueFormText(new FormData(event.currentTarget), 'watcher'), 'PUT');
      }}>
        <Input type="search" label={t('issue-extras.findWatcher')} maxLength={120} value={search}
          onChange={(event) => setSearch(event.target.value)} />
        {options && <Field label={t('issue-extras.watcher')}>
          <select name="watcher" ref={selected} defaultValue="" required>
            <option value="">{t('issues.none')}</option>
            {candidates.map(({id, name}) => <option key={id} value={id}>{name}</option>)}
          </select>
        </Field>}
        {!members.loaded && !members.error && <Loading />}
        {members.loaded && !options && <p className="issue-muted">{t('issue-extras.noWatcherCandidates')}</p>}
        <Notice error={members.error} />
        <div className="issue-actions">
          {options && <button className="btn primary" disabled={task.busy || (canView && !watchers.loaded)} type="submit">
            {t('issue-extras.addWatcher')}
          </button>}
          {members.hasMore && <More busy={members.busy} more={members.more} />}
        </div>
      </form>}
    </div>
  );
}

function Person({person}: {person: IssuePerson}) {
  return <span className="issue-person"><Avatar name={person.name} /><span>{person.name}</span></span>;
}

export function IssueFlagButton({issue, refresh}: Omit<ParticipationProps, 'version'>) {
  const {t} = useText();
  const [dialog, setDialog] = useState(false);
  const task = useTask();
  const trigger = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  useEffect(() => {
    if (dialog || task.busy || !restoreFocus.current) return;
    const frame = requestAnimationFrame(() => {
      restoreFocus.current = false;
      trigger.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [dialog, task.busy]);
  const flagged = isFlagged(issue);
  const path = issuePath(issue.key) + '/flag';
  const canFlag = !issue.archived && issue.actions.includes('issue-extras.flag');
  const label = t(flagged ? 'issue-extras.unflag' : 'issue-extras.flag');
  function toggleFlag() {
    if (!flagged) {task.clear(); setDialog(true); return;}
    void task.run(async () => {await command(path, 'DELETE'); refresh();});
  }
  useKeyboardCommand(canFlag && !task.busy ? {id: 'flag-issue', label, group: 'issue', run: toggleFlag} : undefined);
  if (!canFlag)
    return flagged ? <span className="issue-extras-flag-label"><FlagIndicator />{t('issue-extras.flagged')}</span> : null;
  function dismiss() {
    restoreFocus.current = true;
    setDialog(false);
  }
  function close() {
    if (!task.busy) dismiss();
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (task.busy) return;
    const comment = issueFormText(new FormData(event.currentTarget), 'comment');
    void task.run(async () => {
      await command<{flagged: boolean}>(path, 'PUT', comment.trim() ? {comment} : {});
      dismiss();
      refresh();
    });
  }
  return (
    <>
      <button type="button" className="btn issue-small-button" data-flagged={flagged || undefined} ref={trigger}
        disabled={task.busy} aria-pressed={flagged} onClick={toggleFlag}>
        <Icon name="flag" />{label}
      </button>
      {!dialog && task.error && <Notice error={task.error} />}
      {dialog && <IssueDialog title={t('issue-extras.flag')} close={close}>
        <form className="issue-extras-form" onSubmit={submit}>
          {issue.actions.includes('issue.comment') && <>
            <MentionEditor label={t('issue-extras.flagComment')} name="comment" rows={4} scope={{projectId: issue.projectId, issueKey: issue.key}} />
            <p className="issue-muted">{t('issue-extras.flagCommentHint')}</p>
          </>}
          <Notice error={task.error} />
          <div className="issue-actions issue-actions-end">
            <button type="button" className="btn" disabled={task.busy} onClick={close}>{t('issues.cancel')}</button>
            <button type="submit" className="btn primary" disabled={task.busy}>{t('issue-extras.flag')}</button>
          </div>
        </form>
      </IssueDialog>}
    </>
  );
}
