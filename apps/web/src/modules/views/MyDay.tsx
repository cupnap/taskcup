import {useEffect, useState} from 'react';
import type {MyDay as Day, MyDayIssue, MyDayNext, MyDayReply} from '@taskcup/shared';
import {Link} from 'react-router-dom';
import {command, get} from '../../client';
import {useText} from '../../i18n';
import {Loading, Notice} from '../../ui/components';
import {codeOf, useTask} from '../../ui/hooks';
import {useSession} from '../../session';
import {useDemoMode} from '../demo/Demo';
import {issuePage} from '../issues/api';
import './my-day.css';

const path = '/views/my-day';
const collapsed = 5;
const expanded = 15;
const openWork = 'assignee = currentUser() AND statusCategory != done';
const startedWork = 'assignee = currentUser() AND statusCategory = in_progress';
const dueWork = openWork + ' AND due <= now() ORDER BY due';
const search = (q: string) => '/search?' + new URLSearchParams({q});

function useAge() {
  const {relativeDate, date} = useText();
  return (value: string) => relativeDate(value) ?? date(value);
}

function Reason({issue}: {issue: MyDayIssue}) {
  const {t, dateOnly} = useText();
  const age = useAge();
  const due = issue.dueDate && dateOnly(issue.dueDate);
  return <>
    {due && <b className={issue.overdue ? 'my-day-late' : undefined}>{t(issue.overdue ? 'views.dayOverdue' : 'views.dayDue', {date: due})}</b>}
    {!due && issue.picked && <span>{t('views.dayPicked')}</span>}
    {issue.lastAction ? <span>{t(`views.dayAction.${issue.lastAction.kind}`, {when: age(issue.lastAction.at)})}</span>
      : issue.priority && <span>{t('views.dayPriority', {name: issue.priority.name})}</span>}
  </>;
}

function IssueLines({items, pick, pickedOnly, busy}: {
  items: readonly MyDayIssue[]; pick?: (issue: MyDayIssue) => void; pickedOnly?: boolean; busy?: boolean;
}) {
  const {t} = useText();
  return <ul className="panel my-day-list">{items.map(issue =>
    <li key={issue.id}>
      <Link to={issuePage(issue.key)}>
        <span className="my-day-title" id={'my-day-' + issue.id}>{issue.title}</span>
        <span className="my-day-meta"><span>{issue.project.name}</span><code>{issue.key}</code><Reason issue={issue} /></span>
      </Link>
      {pick && (issue.picked || !pickedOnly) && <button className="btn" type="button" disabled={busy} aria-describedby={'my-day-' + issue.id} onClick={() => pick(issue)}>
        {t(issue.picked ? 'views.dayUnpick' : 'views.dayPick')}</button>}
    </li>)}</ul>;
}

function Waiting({items}: {items: readonly MyDayReply[]}) {
  const {t} = useText();
  const age = useAge();
  return <section className="my-day-waiting" aria-labelledby="my-day-waiting">
    <h2 id="my-day-waiting">{t('views.dayWaiting')}</h2>
    {items.length ? <ul className="panel my-day-list">{items.map(({issue, ...reply}) => <li key={issue.id}>
      <Link to={issuePage(issue.key) + (reply.commentId ? '#comment-' + reply.commentId : '')}>
        <span className="my-day-meta"><b>{reply.author}</b><span>{age(reply.createdAt)}</span></span>
        <span className="my-day-title">{reply.excerpt || t('views.dayMentioned')}</span>
        <span className="my-day-meta">{issue.title}</span>
      </Link>
    </li>)}</ul> : <p className="muted">{t('views.dayNobodyWaits')}</p>}
  </section>;
}

function Started({items, total, idle}: Day['started']) {
  const {t, number} = useText();
  const [all, setAll] = useState(false);
  const fresh = items.filter(issue => !issue.idle);
  const shown = all ? items : fresh;
  const hidden = !all && fresh.length < items.length;
  if (!items.length) return null;
  return <section aria-labelledby="my-day-started">
    <h2 id="my-day-started">{t('views.dayStarted')}</h2>
    {shown.length > 0 && <IssueLines items={shown} />}
    {hidden && <button className="text-btn" type="button" onClick={() => setAll(true)}>{t('views.dayIdle', {count: number(idle)})}</button>}
    {total > items.length && !hidden && <Link className="text-btn" to={search(startedWork)}>{t('views.daySearch')}</Link>}
  </section>;
}

function Next({day, version, pick, busy}: {day: Day; version: number; pick?: (issue: MyDayIssue) => void; busy: boolean}) {
  const {t, number} = useText();
  const [query, setQuery] = useState({projectId: '', limit: collapsed});
  const [result, setResult] = useState<{query: typeof query; list?: MyDayNext; error?: string}>();
  const {projectId, limit} = query;
  const selected = projectId !== '' || limit !== collapsed;
  useEffect(() => {
    if (!selected) return;
    let active = true;
    get<MyDayNext>(path + '/next?' + new URLSearchParams({...(query.projectId && {projectId: query.projectId}), limit: String(query.limit)})).then(
      list => {if (active) setResult({query, list});},
      (reason: unknown) => {if (active) setResult(previous => ({query, list: previous?.query === query ? previous.list : undefined, error: codeOf(reason)}));},
    );
    return () => {active = false;};
  }, [query, selected, version]);
  const list = (selected && result?.list) || day.next;
  const loading = selected && result?.query !== query;
  const amount = (count: number) => number(count) + (day.capped ? '+' : '');
  const key = day.projects.find(({id}) => id === projectId)?.key;
  return <section aria-labelledby="my-day-next">
    <h2 id="my-day-next">{t('views.dayNext')}</h2>
    {(day.projects.length > 1 || projectId) && <div className="my-day-projects">
      {[{id: '', name: t('views.dayAllProjects'), count: day.next.total}, ...day.projects].map(({id, name, count}) =>
        <button key={id} type="button" aria-pressed={id === projectId} onClick={() => setQuery({projectId: id, limit: collapsed})}>{name} <span>{amount(count)}</span></button>)}
    </div>}
    {selected && !loading && <Notice error={result?.error} />}
    {list.items.length ? <IssueLines items={list.items} pick={pick} busy={busy || loading} /> : <p className="muted">{t('views.dayNothingNext')}</p>}
    {list.total > list.items.length && (limit === collapsed
      ? <button className="text-btn" type="button" disabled={loading} onClick={() => setQuery({projectId, limit: expanded})}>{t('views.dayMore', {count: amount(list.total)})}</button>
      : !loading && <Link className="text-btn" to={search(openWork + (key ? ` AND project = "${key}"` : ''))}>{t('views.daySearch')}</Link>)}
  </section>;
}

// A failed refresh keeps the day on the screen next to the error.
function useDay() {
  const [version, setVersion] = useState(0);
  const [state, set] = useState<{data?: Day; error?: string}>({});
  useEffect(() => {
    let active = true;
    get<Day>(path).then(
      data => {if (active) set({data});},
      (reason: unknown) => {if (active) set(previous => ({data: previous.data, error: codeOf(reason)}));},
    );
    return () => {active = false;};
  }, [version]);
  return {...state, version, refresh: () => setVersion(value => value + 1)};
}

export function MyDay() {
  const {t} = useText();
  const {user} = useSession();
  const demo = useDemoMode();
  const {data, error, version, refresh} = useDay();
  const task = useTask();
  if (!data) return error ? <Notice error={error} /> : <Loading />;
  const pick = demo || !user?.actions?.includes('views.personal.write') ? undefined : (issue: MyDayIssue) => void task.run(async () => {
    try {
      await command(path + '/' + issue.id, 'PUT', {picked: !issue.picked});
    } finally {
      refresh();
    }
  });
  const empty = !data.today.total && !data.started.total && !data.next.total;
  return <div className="my-day">
    <div className="my-day-main">
      <Notice error={task.error ?? error} />
      {data.today.items.length > 0 && <section aria-labelledby="my-day-today">
        <h2 id="my-day-today">{t('views.dayToday')}</h2>
        <IssueLines items={data.today.items} pick={pick} pickedOnly busy={task.busy} />
        {data.today.total > data.today.items.length && <Link className="text-btn" to={search(dueWork)}>{t('views.daySearch')}</Link>}
      </section>}
    </div>
    <Waiting items={data.waiting} />
    <div className="my-day-flow">
      <Started {...data.started} />
      {!empty ? <Next version={version} day={data} pick={pick} busy={task.busy} />
        : data.capped ? <Link className="text-btn" to={search(openWork)}>{t('views.daySearch')}</Link> : <p className="muted">{t('views.emptyAssigned')}</p>}
    </div>
  </div>;
}
