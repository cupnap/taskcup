import {useRef, useState, type CSSProperties, type FormEvent, type ReactNode} from 'react';
import {Link, useOutletContext} from 'react-router-dom';
import {viewsSummaryQuerySchema, type IssueSearchResult, type Project, type ViewsSummaryQuery, type ViewsSummary} from '@taskcup/shared';
import {useText, type MessageKey} from '../../i18n';
import {DateInput} from '../../ui/DateInput';
import {Field, Loading, Notice} from '../../ui/components';
import {useResource} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {personLabel} from '../../ui/identity';
import {issuePage, useIssueMembers, useIssueOptions} from '../issues/api';
import {IssuePicker} from '../issues/common';
import {ActivityPreview, useActivityRefresh} from './Activity';

const dimensions = {
  statusId: ['issues.field.status', 'issues.anyStatus'],
  typeId: ['issues.field.type', 'issues.anyType'],
  priorityId: ['issues.field.priority', 'issues.anyPriority'],
  assigneeId: ['issues.field.assignee', 'issues.anyAssignee'],
} as const;

function FilterSummary({project, active, onApply}: {
  project: Project;
  active: ViewsSummaryQuery;
  onApply: (filter: ViewsSummaryQuery) => void;
}) {
  const {t, number} = useText();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLElement>(null);
  const count = Object.keys(active).length;
  return (
    <details className="project-summary-filter" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className="btn" ref={trigger}><Icon name="filter" />{count
        ? t('views.summary.filterCount', {count: number(count)}) : t('issues.filters')}</summary>
      {open && <SummaryFilterForm project={project} active={active} onApply={filter => {
        onApply(filter);
        setOpen(false);
        trigger.current?.focus();
      }} />}
    </details>
  );
}

function SummaryFilterForm({project, active, onApply}: {
  project: Project;
  active: ViewsSummaryQuery;
  onApply: (filter: ViewsSummaryQuery) => void;
}) {
  const {t} = useText();
  const issueOptions = useIssueOptions(project.id);
  const roster = useIssueMembers(project.actions.includes('project.members.view') ? project.id : undefined);
  const [parent, setParent] = useState<IssueSearchResult | null>(null);
  const [omitParent, setOmitParent] = useState(false);
  const [error, setError] = useState(false);
  const options = {
    statusId: issueOptions.data?.statuses ?? [],
    typeId: issueOptions.data?.types ?? [],
    priorityId: issueOptions.data?.priorities ?? [],
    assigneeId: [{id: 'unassigned', name: t('issues.unassigned')},
      ...roster.items.map(person => ({id: person.userId, name: personLabel(person, t)}))],
  };
  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const selected = Object.fromEntries([...new FormData(event.currentTarget)].filter(([, value]) => !!value));
    const parentId = parent?.id ?? (!omitParent && active.parentId ? active.parentId : undefined);
    const result = viewsSummaryQuerySchema.safeParse({...selected, ...(parentId && {parentId})});
    if (!result.success) {
      setError(true);
      return;
    }
    onApply(result.data);
  }
  return (
    <form className="panel project-summary-filter-panel" onSubmit={apply}>
      <div className="project-summary-filter-grid">
        {(Object.keys(dimensions) as (keyof typeof dimensions)[]).map(key =>
          <Field key={key} label={t(dimensions[key][0])}>
            <select name={key} defaultValue={active[key] ?? ''}>
              <option value="">{t(dimensions[key][1])}</option>
              {active[key] && !options[key].some(item => item.id === active[key]) &&
                <option value={active[key]}>{t(dimensions[key][0])}</option>}
              {options[key].map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </Field>)}
        <DateInput name="from" label={t('views.summary.from')} defaultValue={active.from} />
        <DateInput name="through" label={t('views.summary.through')} defaultValue={active.through} />
        <div className="project-summary-parent">
          {active.parentId && !parent && !omitParent
            ? <div className="issue-actions">
              <span>{t('views.summary.parentSelected')}</span>
              <button type="button" className="text-btn" onClick={() => setOmitParent(true)}>{t('issues.remove')}</button>
            </div>
            : <IssuePicker label={t('issues.field.parent')} projectId={project.id}
              value={parent} onChange={item => {setParent(item); setOmitParent(true);}} />}
        </div>
      </div>
      <Notice error={issueOptions.error ?? roster.error ?? (error ? 'INVALID_INPUT' : undefined)} />
      <div className="issue-actions">
        {roster.hasMore && <button type="button" className="text-btn" disabled={roster.busy} onClick={roster.more}>
          {t('projects.moreUsers')}
        </button>}
        <button type="button" className="btn" onClick={() => onApply({})}>{t('issues.resetFilters')}</button>
        <button className="btn primary">{t('views.summary.apply')}</button>
      </div>
    </form>
  );
}

type BarItem = {id: string | null; name: ReactNode; count: number; color?: string | null; done?: number};
function Breakdown({heading, rows}: {heading: MessageKey; rows: readonly BarItem[]}) {
  const {t, number} = useText();
  const max = rows.reduce((largest, row) => Math.max(largest, row.count), 1);
  return (
    <section className="panel project-summary-breakdown">
      <h3>{t(heading)}</h3>
      {!rows.length && <p className="muted">{t('views.summary.emptyGroup')}</p>}
      {rows.length > 0 && <ul className="project-summary-bars">
        {rows.map(({id, name, count, color, done}) => {
          const value = done ?? count;
          const denominator = done === undefined ? max : count;
          const shade = color && /^#[a-f\d]{6}$/i.test(color) ? color : undefined;
          return <li key={id ?? 'unassigned'}>
            <div><span>{name}</span><strong>{done === undefined ? number(count) :
              t('views.summary.epicCount', {done: number(done), total: number(count)})}</strong></div>
            <span className="project-summary-bar" aria-hidden="true">
              <span style={{'--bar-share': `${value * 100 / denominator}%`, '--bar-color': shade} as CSSProperties} />
            </span>
          </li>;
        })}
      </ul>}
    </section>
  );
}

const cards = {
  created: 'plus',
  updated: 'sync',
  completed: 'checkSquare',
  due: 'calendar',
} as const;

export function ProjectSummary() {
  const {project, base} = useOutletContext<{project: Project; base: string}>();
  const {t} = useText();
  if (!(project.readActions ?? project.actions).includes('issue.view')) return null;
  return <SummaryContent key={project.id} project={project} base={base} title={t('views.summary')} />;
}
function SummaryContent({project, base, title}: {project: Project; base: string; title: string}) {
  const {t, number} = useText();
  const [filters, apply] = useState<ViewsSummaryQuery>({});
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) if (value) params.set(key, value);
  const suffix = params.size ? '?' + params : '';
  const result = useResource<ViewsSummary>(base + '/views/summary' + suffix);
  const version = useActivityRefresh(project.id, result.refresh);
  const summary = result.data;
  return (
    <section className="project-summary">
      <div className="project-summary-heading">
        <h2>{title}</h2>
        <FilterSummary project={project} active={filters} onApply={apply} />
      </div>
      <Notice error={result.error} />
      {!summary && !result.error && <Loading />}
      {summary && <>
        <div className="project-summary-metrics">
          {(Object.keys(cards) as (keyof typeof cards)[]).map(key => <div className="panel project-summary-metric" key={key}>
            <span className={'project-summary-metric-icon ' + key}><Icon name={cards[key]} /></span>
            <div><strong>{number(summary.overview[key])}</strong><span>{t(`views.summary.${key}`)}</span></div>
          </div>)}
        </div>
        {summary.total === 0 && <p className="project-summary-empty muted" role="status">
          {t(params.size ? 'views.summary.emptyFiltered' : 'views.summary.empty')}
        </p>}
        <div className="project-summary-body">
          {summary.total > 0 && <div className="project-summary-breakdowns">
            <Breakdown heading="views.summary.status" rows={summary.status} />
            <Breakdown heading="views.summary.priority" rows={summary.priority} />
            <Breakdown heading="views.summary.type" rows={summary.type} />
            <Breakdown heading="views.summary.assignee" rows={summary.assignee.map(row => ({...row,
              name: row.name ?? t('issues.unassigned'),
            }))} />
            {summary.epics.length > 0 && <Breakdown heading="views.summary.epics" rows={summary.epics.map(row => ({
              ...row, name: <Link to={issuePage(row.key)}><code>{row.key}</code> {row.name}</Link>,
            }))} />}
          </div>}
          <ActivityPreview key={version} path={base + '/views/activity'} fullFeed={base + '/activity'} filters={params} />
        </div>
      </>}
    </section>
  );
}
