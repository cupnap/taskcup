import type {BoardSummary, NavigationEntry, QueryIssue, RecentIssue} from '@taskcup/shared';
import {useEffect, useRef} from 'react';
import {Link, useSearchParams} from 'react-router-dom';
import {hasAction} from '../../feature';
import {useText, type MessageKey} from '../../i18n';
import {features} from '../../registry';
import {useSession} from '../../session';
import {Loading, Notice, Title} from '../../ui/components';
import {usePages} from '../../ui/hooks';
import {useSteadyPages} from '../../ui/steady-reads';
import {Icon, type IconName} from '../../ui/icon';
import {HeaderContextSlot, WorkspaceBreadcrumbs} from '../workspace/header-context';
import {issuePage} from '../issues/api';
import {NavigationStar} from './NavigationStar';
import {navigationHref, useNavigationState} from './navigation-state';
import {MyDay} from './MyDay';
import {ActivityFeed} from './Activity';
import {useVisibleIssuePages} from './visible-issues';

const icons: Record<NavigationEntry['kind'], IconName> = {
  project: 'folder',
  board: 'board',
  dashboard: 'dashboard',
  filter: 'filter',
  plan: 'calendar',
};

const tabs = ['day', 'assigned', 'worked', 'viewed', 'starred', 'boards', 'recent'] as const;
type Tab = typeof tabs[number];
function isTab(value: string | null): value is Tab {
  return tabs.some(tab => tab === value);
}

function EmptyOrLoading({loaded, error, total, empty}: {loaded: boolean; error?: string; total: number; empty: MessageKey}) {
  const {t} = useText();
  if (error) return <Notice error={error} />;
  if (!loaded) return <Loading />;
  return total ? null : <p className="muted views-empty">{t(empty)}</p>;
}

function More({busy, more}: {busy: boolean; more: () => void}) {
  const {t} = useText();
  return <button className="btn" disabled={busy} type="button" onClick={more}>{t('workspace.more')}</button>;
}

export function RecentIssueList() {
  const {t, date} = useText();
  const {historyVersion} = useNavigationState();
  const result = useVisibleIssuePages<RecentIssue>('/views/recent-issues', historyVersion);
  return <>
    <EmptyOrLoading {...result} total={result.items.length} empty="views.emptyViewed" />
    <ul className="views-results">
      {result.items.map(issue => <li key={issue.id}>
        <Link to={issuePage(issue.key)}><code>{issue.key}</code><span>{issue.title}</span></Link>
        <time aria-label={t('views.lastViewed')} dateTime={issue.visitedAt}>{date(issue.visitedAt)}</time>
      </li>)}
    </ul>
    {result.hasMore && <More {...result} />}
  </>;
}

function IssueList({worked, userId}: {worked: boolean; userId: string}) {
  const q = worked
    ? 'key IN updatedBy(' + JSON.stringify(userId) + ') ORDER BY updated DESC'
    : 'assignee = currentUser() AND statusCategory != done ORDER BY updated DESC';
  const result = useVisibleIssuePages<QueryIssue>('/query/search?' + new URLSearchParams({q}));
  return <>
    <EmptyOrLoading {...result} total={result.items.length} empty={worked ? 'views.emptyWorked' : 'views.emptyAssigned'} />
    <ul className="views-results">
      {result.items.map(issue => <li key={issue.id}>
        <Link to={issuePage(issue.key)}><code>{issue.key}</code><span>{issue.title}</span></Link>
      </li>)}
    </ul>
    {result.hasMore && <More {...result} />}
  </>;
}

function NavigationList({mode}: {mode: 'recent' | 'starred'}) {
  const {t} = useText();
  const {version} = useNavigationState();
  const result = useSteadyPages<NavigationEntry>('/views/navigation?mode=' + mode, version);
  return <>
    <EmptyOrLoading {...result} total={result.items.length} empty={mode === 'starred' ? 'views.emptyStarred' : 'views.emptyRecent'} />
    <ul className="views-results">
      {result.items.map(entry => <li key={entry.kind + entry.id}>
        <Link to={navigationHref(entry)}><Icon name={icons[entry.kind]} /><span>{entry.name}</span></Link>
        <span className="muted views-kind">{t(`views.${entry.kind}`)}</span>
        <NavigationStar kind={entry.kind} id={entry.id} entry={entry} />
      </li>)}
    </ul>
    {result.hasMore && <More {...result} />}
  </>;
}

function BoardsList() {
  const result = usePages<BoardSummary>('/boards');
  return <>
    <EmptyOrLoading {...result} total={result.items.length} empty="views.emptyBoards" />
    <ul className="views-results">
      {result.items.map(board => <li key={board.id}>
        <Link to={'/boards/' + board.id}><Icon name="board" /><span>{board.name}</span></Link>
      </li>)}
    </ul>
    {result.hasMore && <More {...result} />}
  </>;
}

export function YourWork() {
  const {t} = useText();
  const {user} = useSession();
  const allowed = user?.actions?.includes('views.personal.read') ?? false;
  const [params] = useSearchParams();
  const selected = params.get('section');
  const extensions = features.flatMap(feature => feature.yourWorkPages ?? [])
    .filter(page => !isTab(page.id) && hasAction(page.permission, user?.actions))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const extension = extensions.find(page => page.id === selected);
  const tab = isTab(selected) ? selected : extension ? undefined : 'day';
  const active = extension?.id ?? tab;
  const links = [...tabs.map(id => ({id, label: `views.${id}` as const})), ...extensions];
  const tabRow = useRef<HTMLElement>(null);
  useEffect(() => {
    const row = tabRow.current;
    if (!row) return;
    const reveal = () => {
      const active = row.querySelector('[aria-current="page"]');
      if (!active) return;
      const item = active.getBoundingClientRect();
      const bounds = row.getBoundingClientRect();
      if (item.left < bounds.left) row.scrollLeft += item.left - bounds.left;
      if (item.right > bounds.right) row.scrollLeft += item.right - bounds.right;
    };
    reveal();
    const size = new ResizeObserver(reveal);
    size.observe(row);
    return () => size.disconnect();
  }, [active, allowed]);
  if (!user || !allowed) return <Notice error="FORBIDDEN" />;
  return <section className="views-work">
    <HeaderContextSlot><WorkspaceBreadcrumbs section="views.work" /></HeaderContextSlot>
    <Title title={t('views.work')} />
    <nav className="tabs views-work-tabs" aria-label={t('views.work')} ref={tabRow}
      onFocus={event => event.target.scrollIntoView({block: 'nearest', inline: 'nearest'})}>
      {links.map(({id, label}) => <Link key={id} to={'/your-work?' + new URLSearchParams({section: id})}
        className={active === id ? 'active' : undefined} aria-current={active === id ? 'page' : undefined}>
        {t(label)}
      </Link>)}
    </nav>
    {tab === 'day' ? <MyDay /> : <section className="panel views-work-panel" aria-label={t(extension?.label ?? `views.${tab ?? 'assigned'}`)}>
      {extension?.element}
      {tab === 'assigned' || tab === 'worked' ? <IssueList key={tab} worked={tab === 'worked'} userId={user.id} /> : null}
      {tab === 'boards' && <BoardsList />}
      {tab === 'viewed' && <RecentIssueList />}
      {tab === 'starred' && <NavigationList mode="starred" />}
      {tab === 'recent' && <NavigationList mode="recent" />}
    </section>}
    {tab === 'worked' && <div className="views-work-activity"><ActivityFeed path="/views/activity" /></div>}
  </section>;
}
