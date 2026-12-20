import {useEffect, useMemo, useRef, useState, type FormEvent} from 'react';
import {Link, useOutletContext} from 'react-router-dom';
import {maxApprovalPeople, workflowApprovalPeoplePatchSchema, workflowApprovalVoteSchema,
  type Issue, type Page, type Project, type WorkflowApprovalDecision, type WorkflowApprovalParticipant, type WorkflowApprovalRound} from '@taskcup/shared';
import {get, RequestError, send} from '../../client';
import {useText} from '../../i18n';
import {useProjectEvents} from '../../realtime';
import {Field, Loading, Notice} from '../../ui/components';
import {codeOf, usePages, useTask} from '../../ui/hooks';
import {useDemoMode} from '../demo/Demo';
import {PeoplePages, usePeople, type Person} from '../customfields/values';
import {issuePage, issuePath} from '../issues/api';
import {IssueDialog} from '../issues/common';
import './approvals.css';

const views = ['all','mine','pending','completed'] as const;
type View = typeof views[number];
const participantPageSize = 100;
const approvalPath = ({key, id}: WorkflowApprovalRound) => issuePath(key) + '/approvals/' + id;
const visibilityFields = new Set(['securityLevelId', 'assigneeId', 'authorId', 'statusId', 'typeId']);

function useApproverOrder() {
  const {locale} = useText();
  return useMemo(() => {
    const collator = new Intl.Collator(locale, {numeric: true, sensitivity: 'base'});
    return (a: Person, b: Person) => collator.compare(a.name, b.name) || a.id.localeCompare(b.id);
  }, [locale]);
}

function readParticipants(path: string, cursor?: string, options: {signal?: AbortSignal; stored?: boolean} = {}) {
  const query = new URLSearchParams({limit: String(participantPageSize)});
  if (cursor) query.set('cursor', cursor);
  if (options.stored) query.set('view', 'stored');
  return get<Page<WorkflowApprovalParticipant>>(path + '/participants?' + query, {signal: options.signal});
}

export function ApproverPicker({projectId, ids, onChange, current = [], limit = 100}: {
  projectId?: string; ids: string[]; onChange: (ids: string[]) => void; current?: Person[]; limit?: number;
}) {
  const {t} = useText();
  const order = useApproverOrder();
  const people = usePeople(projectId, true);
  const [query, search] = useState('');
  const [visible, setVisible] = useState(participantPageSize);
  const selected = new Set(ids);
  const items = new Map([...current, ...people.items].map(item => [item.id, item]));
  for (const id of ids) {
    if (!items.has(id)) items.set(id, {id, name: t('workflow.approvalUnavailablePerson'), active: false});
  }
  const choices = [...items.values()].filter(item => (item.active !== false || selected.has(item.id)) &&
    item.name.toLowerCase().includes(query.trim().toLowerCase())).sort(order);
  const shown = current.length > participantPageSize ? choices.slice(0, visible) : choices;
  return <fieldset className="approval-picker">
    <legend>{t('workflow.approvalPeople')}</legend>
    <Field label={t('workflow.approvalSearchPeople')}>
      <input type="search" value={query} onChange={event => {
        search(event.target.value);
        setVisible(participantPageSize);
      }}/>
    </Field>
    <div className="approval-choices">
      {shown.map(item => <label key={item.id}>
        <input type="checkbox" checked={selected.has(item.id)} onChange={event => onChange(event.target.checked
          ? [...ids, item.id] : ids.filter(id => id !== item.id))} disabled={ids.length >= limit && !selected.has(item.id)}/>
        {item.name}
      </label>)}
      {people.loaded && !choices.length && <p className="muted">{t('projects.noPeople')}</p>}
    </div>
    {shown.length < choices.length
      ? <button type="button" className="text-btn approval-more-people" onClick={() => setVisible(value => value + participantPageSize)}>
        {t('workflow.approvalMoreChoices')}
      </button>
      : <PeoplePages result={people}/>}
  </fieldset>;
}

function ManageApproval({round, projectId, close, refresh, loadRoster, selected, select}: {
  round: WorkflowApprovalRound; projectId: string; close: () => void; refresh: (updateIssue?: boolean) => void; loadRoster: boolean;
  selected?: string[]; select: (ids: string[]) => void;
}) {
  const {t, number} = useText();
  const [roster, setRoster] = useState(() => loadRoster ? undefined : round.approvals);
  const [count, setCount] = useState(0);
  const [attempt, retry] = useState(0);
  const {run, error} = useTask();
  const path = approvalPath(round);
  useEffect(() => {
    if (!loadRoster) return;
    const controller = new AbortController();
    void run(async () => {
      const loaded = new Map<string, WorkflowApprovalParticipant>();
      let cursor: string | null = null;
      do {
        const page: Page<WorkflowApprovalParticipant> = await readParticipants(path, cursor ?? undefined, {signal: controller.signal});
        if (controller.signal.aborted) return;
        for (const person of page.items) loaded.set(person.id, person);
        cursor = page.nextCursor;
        setCount(loaded.size);
      } while (cursor);
      setRoster([...loaded.values()]);
    });
    return () => controller.abort();
  }, [path, loadRoster, attempt, run]);
  return <IssueDialog title={t('workflow.approvalManage')} close={close}>
    {roster ? <ManageApprovalForm round={round} roster={roster} projectId={projectId} close={close} refresh={refresh}
      ids={selected ?? roster.map(person => person.id)} select={select}/> :
      <div className="wf-form">
        {error ? <Notice error={error}/> : <p role="status" className="loading">
          {t('workflow.approvalLoadingPeople', {count: number(count)})}
        </p>}
        <div className="wf-actions">
          <button type="button" className="btn" onClick={close}>{t('workflow.cancel')}</button>
          {error && <button type="button" className="btn" onClick={() => {
            setCount(0);
            retry(value => value + 1);
          }}>{t('workflow.approvalRetryPeople')}</button>}
        </div>
      </div>}
  </IssueDialog>;
}

function ManageApprovalForm({round, roster, projectId, close, refresh, ids, select}: {
  round: WorkflowApprovalRound; roster: WorkflowApprovalParticipant[]; projectId: string; close: () => void;
  refresh: (updateIssue?: boolean) => void; ids: string[]; select: (ids: string[]) => void;
}) {
  const {t} = useText();
  const task = useTask();
  function submit(event: FormEvent) {
    event.preventDefault();
    void task.run(async () => {
      const before = new Set(roster.map(person => person.id));
      const selected = new Set(ids);
      const add = ids.filter(id => !before.has(id));
      const remove = [...before].filter(id => !selected.has(id));
      const keep = ids.filter(id => before.has(id));
      const revised = await send<WorkflowApprovalRound>(approvalPath(round) + '/people', 'PATCH', workflowApprovalPeoplePatchSchema, {
        version: round.version,
        ...(add.length && {add}),
        ...(remove.length && (remove.length > keep.length ? {removeExcept: keep} : {remove})),
      });
      close();
      refresh(revised.state !== 'pending');
    });
  }
  return <form className="wf-form" onSubmit={submit}>
    {round.requiredPerGroup && <p className="muted">{t('workflow.approvalAssignGroupPeople')}</p>}
    <ApproverPicker projectId={projectId} ids={ids} onChange={select} current={roster} limit={maxApprovalPeople}/>
    <Notice error={task.error}/>
    <div className="wf-actions">
      <button type="button" className="btn" onClick={close}>{t('workflow.cancel')}</button>
      <button type="submit" className="btn primary" disabled={task.busy}>{t('workflow.apply')}</button>
    </div>
  </form>;
}

function ApprovalParticipants({round, stored, revision, pages, requestPage}: {
  round: WorkflowApprovalRound; stored: boolean; revision: number; pages: number; requestPage: () => void;
}) {
  const {t, number} = useText();
  const order = useApproverOrder();
  const path = approvalPath(round);
  const cursor = round.approvalsCursor ?? null;
  // A refresh can return a new object for the same round and cursor.
  const snapshot = JSON.stringify([path, round.version, round.state, stored, revision, cursor]);
  const [loaded, setLoaded] = useState<{snapshot: string; depth: number; page: Page<WorkflowApprovalParticipant>}>();
  const [failure, setFailure] = useState<{snapshot: string; pages: number; error: string; inaccessible: boolean}>();
  const list = useRef<HTMLUListElement>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  const extra = loaded?.snapshot === snapshot ? loaded : undefined;
  const depth = extra?.depth ?? 0;
  const nextCursor = extra ? extra.page.nextCursor : cursor;
  const currentFailure = failure?.snapshot === snapshot && failure.pages === pages ? failure : undefined;
  const error = currentFailure?.error;
  const busy = depth < pages && Boolean(nextCursor) && !error;
  const combined = new Map((extra?.page.items ?? []).map(person => [person.id, person]));
  for (const person of round.approvals) combined.set(person.id, person);
  const items = [...combined.values()].sort(order);

  useEffect(() => {
    if (!busy || !nextCursor) return;
    const controller = new AbortController();
    async function read() {
      const items = new Map((extra?.page.items ?? []).map(person => [person.id, person]));
      let next: string | null = nextCursor;
      let count = depth;
      while (next && count < pages) {
        const page = await readParticipants(path, next, {stored, signal: controller.signal});
        if (controller.signal.aborted) return;
        for (const person of page.items) items.set(person.id, person);
        next = page.nextCursor;
        count++;
      }
      if (!next && document.activeElement === moreButton.current) list.current?.focus();
      setLoaded({snapshot, depth: count, page: {items: [...items.values()], nextCursor: next}});
    }
    void read().catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      const inaccessible = cause instanceof RequestError && [401, 403, 404].includes(cause.status);
      if (inaccessible) setLoaded(undefined);
      setFailure({snapshot, pages, error: codeOf(cause), inaccessible});
    });
    return () => controller.abort();
  }, [busy, depth, extra, nextCursor, pages, path, snapshot, stored]);

  function more() {
    if (busy) return;
    if (error) setFailure(undefined);
    else requestPage();
  }
  if (currentFailure?.inaccessible) return <Notice error={error}/>;
  if (!items.length && !nextCursor) return null;
  return <>
    <ul className={'approval-people' + (round.approvalsCursor ? ' approval-people-paged' : '')} ref={list}
      tabIndex={round.approvalsCursor ? 0 : undefined} aria-label={t('workflow.approvalPeople')} aria-busy={busy}>
      {items.map(person => <li key={person.id}>
        <span>{person.name}</span>
        <span className="muted">{t(`workflow.approvalDecision.${person.decision ?? 'waiting'}`)}</span>
      </li>)}
    </ul>
    {nextCursor && <button type="button" className="text-btn approval-more-people" ref={moreButton}
      aria-disabled={busy} onClick={more}>{t(error ? 'workflow.approvalRetryPeople' : 'workflow.approvalMorePeople')}</button>}
    {extra && <span className="sr-only" role="status">{t('workflow.approvalShownPeople', {count: number(items.length)})}</span>}
    <Notice error={error}/>
  </>;
}

function ApprovalCard({round, projectId, refresh, showIssue, visible, revision}: {
  round: WorkflowApprovalRound; projectId: string; refresh: (updateIssue?: boolean) => void;
  showIssue: boolean; visible: boolean; revision: number;
}) {
  const {t, date, number} = useText();
  const task = useTask();
  const [managing, manage] = useState<{version: number; selected?: string[]}>();
  const [pages, setPages] = useState(0);
  const manageButton = useRef<HTMLButtonElement>(null);
  const limitExceeded = round.state === 'pending' && round.approverLimitExceeded;
  const canManage = !useDemoMode() && round.canManage;
  const managingVersion = managing?.version;
  const canResume = !limitExceeded && canManage && managingVersion === round.version;
  useEffect(() => {
    if (visible && managingVersion !== undefined && !canResume) manage(undefined);
  }, [visible, managingVersion, canResume]);
  function closeEditor() {
    manage(undefined);
    requestAnimationFrame(() => manageButton.current?.focus());
  }
  function vote(decision: WorkflowApprovalDecision) {
    void task.run(async () => {
      await send(approvalPath(round) + '/decision', 'POST', workflowApprovalVoteSchema, {decision});
      refresh();
    });
  }
  if (!visible) return null;
  return <article className="approval-card">
    <header className="approval-card-top">
      <div>{showIssue && <Link to={issuePage(round.key)}>{t('workflow.approvalIssue', {key:round.key, title:round.title})}</Link>}
        <h4>{round.name}</h4></div>
      <span className={'approval-state approval-' + (limitExceeded || round.needsApprovers ? 'needs-people' : round.state)}>
        {t(limitExceeded ? 'workflow.approvalLimitExceeded' : round.needsApprovers
          ? 'workflow.approvalNeedsPeople' : `workflow.approvalState.${round.state}`)}
      </span>
    </header>
    <time dateTime={round.requestedAt}>{date(round.requestedAt)}</time>
    {!limitExceeded && round.state === 'pending' && round.requiredApprovals != null && <p className="muted">
      {round.requiredPerGroup ? t('workflow.approvalGroupRequirement', {required: number(round.requiredApprovals)})
        : t('workflow.approvalProgress', {approved: number(round.approvedCount ?? round.approvals.filter(person => person.decision === 'approve').length),
          required: number(round.requiredApprovals)})}
    </p>}
    {limitExceeded ? <p className="muted">{t('workflow.approvalLimitResolution', {limit: number(maxApprovalPeople)})}</p>
      : <ApprovalParticipants round={round} stored={showIssue} revision={revision} pages={pages} requestPage={() => setPages(value => value + 1)}/>}
    {!limitExceeded && round.needsApprovers && <p className="muted">{!round.closedFields
      ? t(canManage ? 'workflow.approvalNoPeople' : 'workflow.approvalAwaitingPeople')
      : round.closedFields.length ? t('workflow.approvalClosedFields', {fields: round.closedFields.join(', ')}) : t('workflow.approvalClosed')}</p>}
    {!limitExceeded && (round.canVote || canManage) && <div className="wf-actions">
      {round.canVote && <>
        <button type="button" className="btn primary" onClick={() => vote('approve')} disabled={task.busy}>{t('workflow.approvalApprove')}</button>
        <button type="button" className="btn" onClick={() => vote('decline')} disabled={task.busy}>{t('workflow.approvalDecline')}</button>
      </>}
      {canManage && <button type="button" className="text-btn" ref={manageButton} onClick={() => manage({version:round.version})}>
        {t(round.needsApprovers ? 'workflow.approvalAddPeople' : 'workflow.approvalManage')}
      </button>}
    </div>}
    <Notice error={task.error}/>
    {canResume && <ManageApproval round={round} projectId={projectId} loadRoster={showIssue || !!round.approvalsCursor}
      selected={managing?.selected} select={selected => manage(current => current && {...current, selected})}
      refresh={refresh} close={closeEditor}/>}
  </article>;
}

function ApprovalList({path, projectId, issue, pending, updateIssue}: {
  path: string | null; projectId: string; issue?: Issue; pending?: boolean; updateIssue?: () => void;
}) {
  const {t} = useText();
  const [version, setVersion] = useState(0);
  const [revision, setRevision] = useState(0);
  const list = usePages<WorkflowApprovalRound>(path, version);
  const [previous, remember] = useState<{path: string; revision: number; items: WorkflowApprovalRound[]}>();
  useEffect(() => {
    if (path && list.loaded && !list.error) remember({path, revision, items: list.items});
  }, [path, list.loaded, list.items, list.error, revision]);
  const refresh = (update = true) => {
    setVersion(value => value+1);
    if (update) updateIssue?.();
  };
  const revalidate = () => {
    setRevision(value => value + 1);
    refresh(false);
  };
  useProjectEvents(path ? projectId : undefined, event => {
    const issueEvent = 'issueId' in event.payload && (!issue || event.payload.issueId === issue.id);
    const updated = issueEvent && event.type === 'issue.updated' ? event.payload : undefined;
    const issueVisibilityChanged = issueEvent && (
      event.type === 'issue.deleted' || event.type === 'issue-ops.moved' || event.type === 'issue-ops.archived' ||
      event.type === 'issue-ops.restored' || event.type === 'customfields.values.changed' ||
      updated && (updated.archived || updated.movedFrom || updated.fields.some(field => visibilityFields.has(field))));
    if (event.type === 'workflow.published' || event.type === 'workflow.approval.reconciled' || issueVisibilityChanged) revalidate();
    else if (issueEvent && (event.type === 'workflow.approval.required' || event.type === 'workflow.approval.completed' ||
      updated?.fields.some(field => field.startsWith('approval')))) refresh(false);
  }, revalidate);
  const cached = previous?.path === path ? previous : undefined;
  const items = list.loaded ? list.items : cached?.items ?? [];
  // Keep the mounted cards' pagination depth while fresh permissions are checked.
  const visible = list.loaded || cached?.revision === revision;
  const shown = pending ? items.filter(round => round.state === 'pending') : items;
  if (!path || (pending && !shown.length)) return null;
  if (list.error) return <Notice error={list.error}/>;
  if (!visible && !shown.length) return <Loading/>;
  if (!items.length) return <p className="muted">{t('workflow.approvalEmpty')}</p>;
  return <div className="approval-stack">
    {pending && <h3>{t('workflow.approvals')}</h3>}
    {!visible && <Loading/>}
    {shown.map(round => <ApprovalCard key={round.id} round={round} projectId={projectId} showIssue={!issue} refresh={refresh}
      visible={visible} revision={revision}/>)}
    {!pending && list.hasMore && <button type="button" className="btn" onClick={list.more} disabled={list.busy}>{t('workflow.approvalMore')}</button>}
  </div>;
}

export function IssueApprovals({issue, refresh}: {issue: Issue; refresh: () => void}) {
  return <ApprovalList path={issue.archivedAt ? null : issuePath(issue.key) + '/approvals'}
    projectId={issue.projectId} issue={issue} pending updateIssue={refresh}/>;
}

export function IssueApprovalHistory({issue, refresh}: {issue: Issue; refresh: () => void}) {
  return <ApprovalList path={issuePath(issue.key) + '/approvals'}
    projectId={issue.projectId} issue={issue} updateIssue={refresh}/>;
}

export function ProjectApprovals() {
  const {t} = useText();
  const {project, base} = useOutletContext<{project: Project; base: string}>();
  const [view, setView] = useState<View>('all');
  return <section className="approval-page">
    <header className="approval-card-top">
      <h2>{t('workflow.approvals')}</h2>
      {project.actions.includes('workflow.manage') && <Link className="btn" to={base + '/settings/workflow'}>
        {t('workflow.approvalConfigure')}
      </Link>}
    </header>
    <Field label={t('workflow.approvalView')}>
      <select value={view} onChange={event => setView(event.target.value as View)}>{views.map(value =>
        <option value={value} key={value}>{t(`workflow.approvalView.${value}`)}</option>)}</select>
    </Field>
    <ApprovalList path={base + '/approvals?' + new URLSearchParams({view})} projectId={project.id}/>
  </section>;
}
