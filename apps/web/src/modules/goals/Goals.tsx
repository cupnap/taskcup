import {useState} from 'react';
import {goalIdSchema, goalLinkedIssuesSchema, goalOptionsSchema, goalPatchSchema, type Goal, type Project} from '@taskcup/shared';
import {Link, useOutletContext, useParams} from 'react-router-dom';
import {send} from '../../client';
import {useText} from '../../i18n';
import {useProjectEvents} from '../../realtime';
import {useSession} from '../../session';
import {Badge, EmptyState, Input, Loading, Notice, Title} from '../../ui/components';
import {formatCalendarDay} from '../../ui/DateTimeInput';
import {usePages, useResource, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {issuePage, useDelayed} from '../issues/api';
import {More} from '../issues/common';
import {HeaderContextSlot, WorkspaceBreadcrumbs} from '../workspace/header-context';
import {GoalEditor, type GoalDraft} from './GoalEditor';
import {GoalHistory} from './History';
import {goalOptionsPath, goalPath, goalsPath} from './paths';
import {FollowButton, GoalScore, GoalStatus, Updates} from './Updates';

type DirectoryOption = ReturnType<typeof goalOptionsSchema.parse>['items'][number];
type LinkedIssue = ReturnType<typeof goalLinkedIssuesSchema.parse>['items'][number];

export function GoalsDirectory() {
  const {t} = useText();
  const [search, setSearch] = useState('');
  const q = useDelayed(search.trim());
  const result = usePages<DirectoryOption>(goalOptionsPath + '?' + new URLSearchParams({q}));
  return <section className="goals-workspace">
    <HeaderContextSlot><WorkspaceBreadcrumbs section="goals.title" /></HeaderContextSlot>
    <Title title={t('goals.title')}>
      <Link className="btn" to="/projects">{t('goals.browseProjects')}</Link>
    </Title>
    <Input type="search" label={t('goals.search')} value={search} maxLength={120}
      onChange={event => setSearch(event.currentTarget.value)} />
    <Notice error={result.error} />
    {!result.loaded && !result.error && <Loading />}
    {result.loaded && !result.items.length && <EmptyState icon="flag" title={t('goals.empty')}
      hint={t(q ? 'goals.noMatches' : 'goals.emptyRead')} />}
    {!!result.items.length && <ul className="goals-list panel">
      {result.items.map(goal => <li key={goal.id}>
        <div>
          <Link to={goalPath(goal.projectId, goal.id)}>{goal.name}</Link>
          <div className="goals-parent">{goal.projectName}</div>
        </div>
        <GoalStatus status={goal.status} />
      </li>)}
    </ul>}
    {result.hasMore && <More busy={result.busy} more={result.more} />}
  </section>;
}

function GoalList({items, projectId, showParent}: {items: readonly Goal[]; projectId: string; showParent?: boolean}) {
  const {t} = useText();
  const names = new Map(items.map(({id, name}) => [id, name]));
  return <ul className="goals-list panel">
    {items.map(goal => <li key={goal.id}>
      <div>
        <Link to={goalPath(projectId, goal.id)}>{goal.name}</Link>
        {showParent && goal.parentId && <div className="goals-parent">
          <Icon name="hierarchy" />
          <Link to={goalPath(projectId, goal.parentId)}>{names.get(goal.parentId) ?? t('goals.parent')}</Link>
        </div>}
      </div>
      {goal.archivedAt ? <Badge text={t('goals.archived')} variant="neutral" /> : <GoalStatus status={goal.status} />}
    </li>)}
  </ul>;
}

export function ProjectGoals() {
  const {project} = useOutletContext<{project: Project}>();
  const {t} = useText();
  const [draft, setDraft] = useState<GoalDraft>();
  const [search, setSearch] = useState('');
  const [revision, setRevision] = useState(0);
  const q = useDelayed(search.trim());
  const result = usePages<Goal>(goalsPath(project.id) + '?' + new URLSearchParams({q}), revision);
  const refresh = () => setRevision(value => value + 1);
  const manage = project.actions.includes('goals.manage');
  useProjectEvents(project.id, event => {
    if (event.type === 'goals.changed' ||
      (event.type === 'goals.status.published' || event.type === 'goals.status.updated' ||
        event.type === 'goals.status.deleted') && event.payload.goalId) refresh();
  }, refresh);
  return <section className="goals-workspace">
    <header className="goals-heading">
      <h2>{t('goals.title')}</h2>
      {manage && <button className="btn primary" type="button" onClick={() => setDraft({})}>
        <Icon name="plus" />{t('goals.create')}
      </button>}
    </header>
    <Input type="search" label={t('goals.search')} value={search} maxLength={120}
      onChange={event => setSearch(event.currentTarget.value)} />
    <Notice error={result.error} />
    {!result.loaded && !result.error && <Loading />}
    {result.loaded && !result.items.length && (q
      ? <p className="muted" role="status">{t('goals.noMatches')}</p>
      : <EmptyState icon="flag" title={t('goals.empty')} hint={t(manage ? 'goals.emptyCreate' : 'goals.emptyRead')} />)}
    {result.items.length > 0 && <GoalList items={result.items} projectId={project.id} showParent />}
    {result.hasMore && <More busy={result.busy} more={result.more} />}
    {draft && <GoalEditor project={project} draft={draft} close={() => setDraft(undefined)} saved={() => {
      setDraft(undefined);
      refresh();
    }} />}
  </section>;
}

function LinkedIssues({path, projectId}: {path: string; projectId: string}) {
  const {t} = useText();
  const [revision, setRevision] = useState(0);
  const result = usePages<LinkedIssue>(path + '/issues', revision);
  const refresh = () => setRevision(value => value + 1);
  useProjectEvents(projectId, event => {
    if (event.type === 'issue.deleted' && result.items.some(item => item.id === event.payload.issueId) ||
      event.type === 'issue.updated' && event.payload.fields.includes('goals')) refresh();
  }, refresh);
  return <section className="goals-section">
    <h2>{t('goals.linkedIssues')}</h2>
    <Notice error={result.error} />
    {!result.loaded && !result.error && <Loading />}
    {result.loaded && !result.items.length && <p className="muted">{t('goals.emptyIssues')}</p>}
    {result.items.length > 0 && <ul className="goals-list panel">
      {result.items.map(issue => <li key={issue.id}>
        <Link to={issuePage(issue.key)}><code>{issue.key}</code>{' '}{issue.title}</Link>
      </li>)}
    </ul>}
    {result.hasMore && <More busy={result.busy} more={result.more} />}
  </section>;
}

function GoalBody({id, project}: {id: string; project: Project}) {
  const {t, locale} = useText();
  const {user} = useSession();
  const [draft, setDraft] = useState<GoalDraft>();
  const [revision, setRevision] = useState(0);
  const archive = useTask();
  const path = goalPath(project.id, id);
  const goal = useResource<Goal>(path);
  const parent = useResource<Goal>(goal.data?.parentId ? goalPath(project.id, goal.data.parentId) : null);
  const subgoals = usePages<Goal>(goalsPath(project.id) + '?' + new URLSearchParams({parentId: id}), revision);
  const manage = project.actions.includes('goals.manage');
  const refresh = () => {
    setRevision(value => value + 1);
    goal.refresh();
  };
  useProjectEvents(project.id, event => {
    if (event.type === 'goals.changed' ||
      (event.type === 'goals.status.published' || event.type === 'goals.status.updated' ||
        event.type === 'goals.status.deleted') && event.payload.goalId) {
      refresh();
      parent.refresh();
    }
  }, refresh);
  if (!goal.data) return goal.error ? <Notice error={goal.error} /> : <Loading />;
  const current = goal.data;
  const edit = project.actions.includes('goals.edit') &&
    (manage || (current.ownerId === user?.id && project.actions.includes('goals.publish')));
  return <div className="goals-workspace">
    <nav aria-label={t('goals.title')} className="goals-breadcrumbs">
      <Link to={goalsPath(project.id)}>{t('goals.openProject')}</Link>
      {parent.data && <><Icon name="chevron" /><Link to={goalPath(project.id, parent.data.id)}>{parent.data.name}</Link></>}
    </nav>
    <div className="panel goals-summary">
      <header className="goals-heading">
        <h2>{current.name}</h2>
        <div className="goals-controls">
          <FollowButton path={path} enabled={project.actions.includes('goals.follow')} />
          {edit && <button className="btn" type="button" onClick={() => setDraft({goal: current})}>{t('goals.edit')}</button>}
          {edit && <button className="btn" type="button" disabled={archive.busy} onClick={() => {
            void archive.run(async () => {
              await send(path, 'PATCH', goalPatchSchema, {archived: !current.archivedAt, version: current.version});
              refresh();
            });
          }}>
            <Icon name={current.archivedAt ? 'sync' : 'archive'} />
            {t(current.archivedAt ? 'goals.restore' : 'goals.archive')}
          </button>}
        </div>
      </header>
      <div className="goals-update-meta">
        <GoalStatus status={current.status} />
        {current.score != null && <GoalScore score={current.score} />}
        {current.archivedAt && <Badge text={t('goals.archived')} variant="neutral" />}
        {current.ownerName && <span>{t('goals.ownerValue', {name: current.ownerName})}</span>}
        {current.targetDate && <span className="goals-date-meta">
          {t('goals.targetDate')}
          <time dateTime={current.targetDate}>{formatCalendarDay(current.targetDate, locale)}</time>
        </span>}
      </div>
      <Notice error={archive.error} />
      {current.description && <p className="goals-prose">{current.description}</p>}
    </div>
    <div className="goals-columns">
      <Updates project={project} goal={current} refresh={goal.refresh} />
      <div className="goals-column">
        <section className="goals-section">
          <header className="goals-heading">
            <h2>{t('goals.subgoals')}</h2>
            {manage && <button className="btn" type="button" onClick={() => setDraft({parentId: id})}>
              <Icon name="plus" />{t('goals.createSubgoal')}
            </button>}
          </header>
          <Notice error={subgoals.error} />
          {!subgoals.loaded && !subgoals.error && <Loading />}
          {subgoals.loaded && !subgoals.items.length && <p className="muted">{t('goals.noSubgoals')}</p>}
          {subgoals.items.length > 0 && <GoalList items={subgoals.items} projectId={project.id} />}
          {subgoals.hasMore && <More busy={subgoals.busy} more={subgoals.more} />}
        </section>
        <LinkedIssues path={path} projectId={project.id} />
        <GoalHistory projectId={project.id} id={id} revision={revision} />
      </div>
    </div>
    {draft && <GoalEditor project={project} draft={draft} close={() => setDraft(undefined)} saved={() => {
      setDraft(undefined);
      refresh();
    }} />}
  </div>;
}

export function GoalDetail() {
  const {project} = useOutletContext<{project: Project}>();
  const params = useParams();
  const address = goalIdSchema.safeParse(params.goalId);
  return address.success ? <GoalBody key={project.id + '/' + address.data} id={address.data} project={project} />
    : <Notice error="NOT_FOUND" />;
}
