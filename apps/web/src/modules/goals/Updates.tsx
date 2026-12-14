import {useEffect, useRef, useState, type ReactNode} from 'react';
import {
  goalFollowSchema, goalIdSchema, goalScoreStatus, goalStatusSchema, goalUpdateDeleteSchema, goalUpdateInputSchema, goalUpdatePatchSchema,
  scoredGoalStatuses, type Goal, type GoalHomeFeedItem, type GoalHomeProject, type GoalScheduleSettings, type GoalUpdate, type Project,
} from '@taskcup/shared';
import {Link, NavLink, useLocation, useOutletContext} from 'react-router-dom';
import {send} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {useProjectEvents} from '../../realtime';
import {Badge, EmptyState, Field, Input, Loading, Notice, ProjectMark, Title} from '../../ui/components';
import {usePages, useResource, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {Dialog} from '../issue-config/controls';
import {issueFormText, useDelayed, useLiveIssuePages} from '../issues/api';
import {More} from '../issues/common';
import {HeaderContextSlot, WorkspaceBreadcrumbs} from '../workspace/header-context';
import {followedUpdatesPath, goalPath, homeProjectDirectoryPath, homeProjectPage, projectUpdatesPath, statusProjectDirectoryPath} from './paths';

type Status = Goal['status'];

export function GoalStatus({status}: {status: Status}) {
  const {t} = useText();
  const variant = status === 'on_track' || status === 'achieved' ? 'live'
    : status === 'at_risk' ? 'goal-at-risk'
    : status === 'off_track' ? 'goal-off-track' : 'neutral';
  return <Badge text={t(`goals.status.${status}`)} variant={variant} />;
}

export function GoalScore({score}: {score: number}) {
  const {t, locale} = useText();
  const value = new Intl.NumberFormat(locale, {minimumFractionDigits: 1, maximumFractionDigits: 1}).format(score);
  return <span>{t('goals.scoreValue', {score: value})}</span>;
}

export function FollowButton({path, enabled}: {path: string; enabled: boolean}) {
  const {t} = useText();
  const result = useResource<{following: boolean}>(enabled ? path + '/follow' : null);
  const task = useTask();
  const [local, setLocal] = useState<{path: string; following: boolean}>();
  const following = local?.path === path ? local.following : result.data?.following;
  if (!enabled) return null;
  return <div>
    {following !== undefined && <button className="btn" type="button" disabled={task.busy} onClick={() => {
      void task.run(async () => {
        const result = await send<{following: boolean}>(path + '/follow', 'PUT', goalFollowSchema, {following: !following});
        setLocal({path, following: result.following});
      });
    }}>
      <Icon name="bell" />{t(following ? 'goals.unfollow' : 'goals.follow')}
    </button>}
    <Notice error={task.error ?? result.error} />
  </div>;
}

export function StatusEditor({path, status, entry, close, saved, scoring}: {
  path: string; status?: Status; entry?: GoalUpdate; close: () => void; saved: () => void; scoring?: boolean;
}) {
  const {t, locale} = useText();
  const task = useTask();
  const [score, setScore] = useState(scoring && entry?.score != null ? String(entry.score) : '');
  const [selected, setSelected] = useState<Status>(entry?.status ?? status ?? 'on_track');
  const scoreFormat = new Intl.NumberFormat(locale, {minimumFractionDigits: 1, maximumFractionDigits: 1});
  return <Dialog title={t(entry ? 'goals.editUpdate' : 'goals.publish')} close={close} busy={task.busy}>
    <form className="goals-form" onSubmit={event => {
      event.preventDefault();
      if (task.busy) return;
      const data = new FormData(event.currentTarget);
      const input = {
        status: score === '' ? selected : goalScoreStatus(Number(score)),
        score: scoring ? (score === '' ? null : Number(score)) : undefined,
        body: issueFormText(data, 'body'),
      };
      void task.run(async () => {
        if (entry) await send(path + '/' + encodeURIComponent(entry.id), 'PATCH', goalUpdatePatchSchema, {...input, version: entry.version});
        else await send(path, 'POST', goalUpdateInputSchema, input);
        saved();
      });
    }}>
      <Field label={t('goals.status')}>
        <select name="status" value={score === '' ? selected : goalScoreStatus(Number(score))}
          disabled={score !== ''} onChange={event => setSelected(goalStatusSchema.parse(event.currentTarget.value))}
          data-initial-focus={score === '' ? true : undefined}>
          {goalStatusSchema.options.map(candidate => <option key={candidate} value={candidate}>{t(`goals.status.${candidate}`)}</option>)}
        </select>
      </Field>
      {scoring && <Field label={t('goals.score')}>
        <select name="score" value={score} onChange={event => setScore(event.currentTarget.value)}
          required={scoredGoalStatuses.some(value => value === selected)}
          data-initial-focus={score !== '' ? true : undefined}>
          <option value="">{t('goals.noScore')}</option>
          {Array.from({length: 11}, (_, index) => index / 10).map(value =>
            <option key={value} value={value}>{scoreFormat.format(value)}</option>)}
        </select>
      </Field>}
      <Field label={t('goals.updateBody')}>
        <textarea name="body" rows={5} maxLength={10000} defaultValue={entry?.body} required />
      </Field>
      <Notice error={task.error} />
      <div className="goals-controls">
        <button type="button" className="btn" disabled={task.busy} onClick={close}>{t('issues.cancel')}</button>
        <button type="submit" className="btn primary" disabled={task.busy}>{t(entry ? 'issues.save' : 'goals.post')}</button>
      </div>
    </form>
  </Dialog>;
}

export function DeleteUpdate({path, entry, close, deleted}: {
  path: string; entry: GoalUpdate; close: () => void; deleted: () => void;
}) {
  const {t} = useText();
  const task = useTask();
  return <Dialog title={t('goals.confirmDeleteUpdate')} close={close} busy={task.busy}>
    <p>{t('goals.deleteUpdateHint')}</p>
    <Notice error={task.error} />
    <div className="goals-controls">
      <button className="btn" type="button" onClick={close} disabled={task.busy} data-initial-focus>{t('issues.cancel')}</button>
      <button className="btn danger" type="button" disabled={task.busy} onClick={() => {
        void task.run(async () => {
          await send(path + '/' + encodeURIComponent(entry.id), 'DELETE', goalUpdateDeleteSchema, {version: entry.version});
          deleted();
        });
      }}>{t('goals.delete')}</button>
    </div>
  </Dialog>;
}

export function StatusFeed<T extends GoalUpdate>({result, home, source, edit, path, revision}: {
  result: ReturnType<typeof usePages<T>>; home?: boolean; source?: (item: T) => ReactNode;
  edit?: (item: T) => ReactNode; path?: string; revision?: number;
}) {
  const {date, t} = useText();
  const {hash} = useLocation();
  const target = goalIdSchema.safeParse(hash.startsWith('#status-update-') ? hash.slice(15) : '');
  const targetId = path && target.success ? target.data : undefined;
  const loaded = result.items.some(update => update.id === targetId);
  const focused = useResource<T>(targetId && path && !loaded ? path + '/' + targetId : null);
  const refreshFocused = useRef(focused.refresh);
  refreshFocused.current = focused.refresh;
  useEffect(() => {
    if (revision) refreshFocused.current();
  }, [revision]);
  const items = focused.data && !loaded ? [focused.data, ...result.items] : result.items;
  const visibleTarget = targetId && (loaded || focused.data?.id === targetId) ? targetId : undefined;
  useEffect(() => {
    if (visibleTarget) document.getElementById('status-update-' + visibleTarget)?.scrollIntoView({block: 'nearest'});
  }, [visibleTarget]);
  return <>
    <Notice error={result.error} />
    <Notice error={focused.error} />
    {!result.loaded && !result.error && <Loading />}
    {result.loaded && !items.length && <EmptyState icon="broadcast" title={t('goals.noUpdates')}
      hint={t(home ? 'goals.emptyHome' : 'goals.emptyUpdates')}>
      {home && <Link className="btn" to="/projects">{t('goals.browseProjects')}</Link>}
    </EmptyState>}
    {items.length > 0 && <ul className="goals-feed">
      {items.map(update => <li className="panel" key={update.id} id={'status-update-' + update.id}>
        {source && <div className="goals-update-source">{source(update)}</div>}
        <div className="goals-heading">
          <div className="goals-update-meta">
            <GoalStatus status={update.status} />
            {update.score != null && <GoalScore score={update.score} />}
            {update.authorName && <span>{update.authorName}</span>}
            <time dateTime={update.createdAt}>{date(update.createdAt)}</time>
            {update.updatedAt && <span>{t('goals.editedAt', {date: date(update.updatedAt)})}</span>}
          </div>
          {edit?.(update)}
        </div>
        <p className="goals-prose">{update.body}</p>
      </li>)}
    </ul>}
    {result.hasMore && <More busy={result.busy} more={result.more} />}
  </>;
}

export function Updates({project, goal, refresh}: {project: Project; goal?: Goal; refresh?: () => void}) {
  const {t} = useText();
  const {user} = useSession();
  const [editing, setEditing] = useState<{entry?: GoalUpdate}>();
  const [deleting, setDeleting] = useState<GoalUpdate>();
  const heading = useRef<HTMLHeadingElement>(null);
  const [revision, setRevision] = useState(0);
  const location = goal ? goalPath(project.id, goal.id) : projectUpdatesPath(project.id);
  const path = goal ? location + '/updates' : location;
  const result = useLiveIssuePages<GoalUpdate>(path, revision);
  const manage = project.actions.includes('goals.manage');
  const publish = !goal?.archivedAt && project.actions.includes('goals.publish') &&
    (!goal || goal.ownerId === user?.id || manage);
  const settings = useResource<Pick<GoalScheduleSettings,'scoreMode'>>(goal && publish ? '/goals/update-settings' : null);
  const ready = !goal || !!settings.data;
  const status = goal?.status ?? result.items[0]?.status;
  useProjectEvents(project.id, event => {
    if ((event.type === 'goals.status.published' || event.type === 'goals.status.updated' || event.type === 'goals.status.deleted') &&
      (event.payload.goalId ?? null) === (goal?.id ?? null))
      setRevision(value => value + 1);
  }, () => setRevision(value => value + 1));
  return <section className="goals-section">
    <header className="goals-heading">
      <div>
        <h2 tabIndex={-1} ref={heading}>{t(goal ? 'goals.goalUpdates' : 'goals.projectUpdates')}</h2>
        {!goal && status && <GoalStatus status={status} />}
      </div>
      <div className="goals-controls">
        {!goal && <FollowButton path={location} enabled={project.actions.includes('goals.follow')} />}
        {publish && <button className="btn primary" type="button" disabled={!ready} onClick={() => setEditing({})}>
          <Icon name="plus" />{t('goals.publish')}
        </button>}
      </div>
    </header>
    <Notice error={settings.error} />
    <StatusFeed result={result} path={path} revision={revision} edit={entry => publish && (goal || manage || entry.authorId === user?.id) &&
      <div className="goals-controls">
        <button className="text-btn" type="button" disabled={!ready} onClick={() => setEditing({entry})}>{t('goals.editUpdate')}</button>
        <button className="text-btn" type="button" onClick={() => setDeleting(entry)}>{t('goals.deleteUpdate')}</button>
      </div>} />
    {editing && <StatusEditor path={path} status={status} entry={editing.entry} scoring={settings.data?.scoreMode === 'score'} close={() => setEditing(undefined)} saved={() => {
      setEditing(undefined);
      setRevision(value => value + 1);
      refresh?.();
    }} />}
    {deleting && <DeleteUpdate path={path} entry={deleting} close={() => setDeleting(undefined)} deleted={() => {
      setDeleting(undefined);
      setRevision(value => value + 1);
      refresh?.();
      requestAnimationFrame(() => heading.current?.focus());
    }} />}
  </section>;
}

export function ProjectUpdates() {
  const {project} = useOutletContext<{project: Project}>();
  return <div className="goals-workspace"><Updates key={project.id} project={project} /></div>;
}

export function UpdateNavigation() {
  const {t} = useText();
  return <nav className="tabs goals-home-tabs" aria-label={t('goals.updates')}>
    <NavLink end to="/status-updates">{t('goals.followedFeed')}</NavLink>
    <NavLink to="/status-updates/projects">{t('goals.projectDirectory')}</NavLink>
    <NavLink to={homeProjectDirectoryPath}>{t('goals.homeProjects')}</NavLink>
  </nav>;
}

export function UpdatesHome() {
  const {t} = useText();
  const result = usePages<GoalHomeFeedItem>(followedUpdatesPath);
  return <div className="goals-workspace">
    <HeaderContextSlot><WorkspaceBreadcrumbs section="goals.updates" /></HeaderContextSlot>
    <Title title={t('goals.updates')} />
    <UpdateNavigation />
    <StatusFeed home result={result} source={item =>
      <Link to={item.homeProject ? homeProjectPage(item.projectId) :
        item.goalId ? goalPath(item.projectId, item.goalId) : projectUpdatesPath(item.projectId)}>
        {item.goalName ?? item.projectName}
      </Link>} />
  </div>;
}

export function StatusProjectDirectory() {
  const {t, date} = useText();
  const [search, setSearch] = useState('');
  const q = useDelayed(search.trim());
  const result = usePages<GoalHomeProject>(statusProjectDirectoryPath + '?' + new URLSearchParams({q}));
  return <section className="goals-workspace">
    <HeaderContextSlot><WorkspaceBreadcrumbs section="goals.projectDirectory" /></HeaderContextSlot>
    <Title title={t('goals.updates')} />
    <UpdateNavigation />
    <Input type="search" label={t('goals.searchProjects')} value={search} maxLength={120}
      onChange={event => setSearch(event.currentTarget.value)} />
    <Notice error={result.error} />
    {!result.loaded && !result.error && <Loading />}
    {result.loaded && !result.items.length && <EmptyState icon="folder" title={t('goals.noProjects')}
      hint={t(q ? 'goals.changeSearch' : 'goals.noProjectsHint')} />}
    {result.items.length > 0 && <ul className="goals-list panel">
      {result.items.map(item => <li key={item.id}>
        <Link className="project-cell" to={projectUpdatesPath(item.id)}>
          <ProjectMark value={item.key} />
          <span><strong>{item.name}</strong><small>{item.key}</small></span>
        </Link>
        <div className="goals-update-meta">
          {item.status && <GoalStatus status={item.status} />}
          {item.lastUpdateAt && <time dateTime={item.lastUpdateAt}>{date(item.lastUpdateAt)}</time>}
          {item.following && <span>{t('goals.following')}</span>}
        </div>
      </li>)}
    </ul>}
    {result.hasMore && <More busy={result.busy} more={result.more} />}
  </section>;
}
