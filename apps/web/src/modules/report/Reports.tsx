import {ProjectInsights} from '../ai-drafts/ProjectInsights';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useOutletContext, useSearchParams } from 'react-router-dom';
import {
  additionalReportGroupFields, boardIdSchema, calendarReportKinds, customStatisticsFieldSchema, dashboardFields,
  dashboardFieldSchema, reportDateFieldSchema, reportDateFields, reportGroupFieldSchema, reportIntervalSchema,
  reportQuerySchema, reportRangeLimit, reportReleaseMarkerSchema, scopeReportKinds, type Board, type BoardSummary, type CustomFieldDefinition, type Project,
  type ProjectReport, type QuerySavedFilter, type ReleaseVersionOption, type ReportGroupField, type ReportInterval, type WorklogReport,
} from '@taskcup/shared';
import { useText, type MessageKey } from '../../i18n';
import { useSession } from '../../session';
import { Field, Loading, Notice } from '../../ui/components';
import { DateInput } from '../../ui/DateInput';
import { boardPath, projectBoardsPath, queryPath, useBoardEpics, useBoardPages, useBoardResource, useBoardSprints } from '../boards/api';
import { boardEventEffect, isBoardFilterCommentEvent, useBoardProjectEvents } from '../boards/board-events';
import {useAgileNavigation} from '../boards/agile-navigation';
import { projectFields } from '../customfields/values';
import { statisticsFieldLabel, StatisticsField } from '../dashboard/StatisticsField';
import { projectVersionsPath } from '../releases/VersionPicker';
import { usePages } from '../../ui/hooks';
import { defaultReportRange } from './dates';
import {reportExtensions} from './extensions';
import { ReportContent } from './ReportContent';
import { SavedReports } from './SavedReports';
import {useDemoMode} from '../demo/Demo';
import {AnalyticsExport} from '../export/AnalyticsExport';

const reportGroups = [
  {label: 'agileReports', kinds: ['burndown', 'burnup', 'velocity', 'flow', 'sprint', 'control']},
  {label: 'issueReports', kinds: ['createdResolved', 'recentlyCreated', 'averageAge', 'resolutionTime', 'timeSince', 'groupBy', 'distribution', 'matrix']},
  {label: 'deliveryReports', kinds: scopeReportKinds},
] as const;
type Kind = typeof reportGroups[number]['kinds'][number];
const reportKinds: Kind[] = reportGroups.flatMap(({kinds}) => [...kinds]);
const demoReportGroups = [{label:'agileReports',kinds:['burndown','burnup','velocity','sprint'] as readonly Kind[]}] as const;
const calendarKinds = new Set<string>(calendarReportKinds);
const dateFieldLabels = {
  created: 'issues.field.createdAt', updated: 'issues.field.updatedAt',
  resolved: 'issues.field.resolvedAt', due: 'issues.field.dueDate',
} as const satisfies Record<typeof reportDateFields[number], MessageKey>;
const validKind = (value: string | null): value is Kind => reportKinds.some(kind => kind === value);

function RangeFields({ from, to, grouping, onApply }: {
  from: string; to: string; grouping?: ReportInterval;
  onApply: (range: { from: string; to: string }) => void;
}) {
  const { t, number } = useText();
  const [invalid, setInvalid] = useState(false);
  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const range = {from: form.get('from'), to: form.get('to')};
    const result = reportQuerySchema.safeParse(grouping
      ? {kind: 'recentlyCreated', interval: grouping, ...range} : {kind: 'flow', ...range});
    if (!result.success || !('from' in result.data)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    onApply({ from: result.data.from, to: result.data.to });
  }
  return (
    <form className="report-range" onSubmit={apply} onChange={() => setInvalid(false)}>
      <DateInput label={t('report.from')} name="from" defaultValue={from} required onValueChange={() => setInvalid(false)} />
      <DateInput label={t('report.to')} name="to" defaultValue={to} required onValueChange={() => setInvalid(false)} />
      <button className="btn" type="submit">{t('report.apply')}</button>
      {invalid && <p className="report-range-error" role="alert">{t('report.invalidRange',{days:number(reportRangeLimit(grouping))})}</p>}
    </form>
  );
}

function SubjectPicker({label, placeholder, unavailable, selected, options, busy, more, change}: {
  label: string; placeholder: string; unavailable: string; selected: string | undefined;
  options: {id: string; name: string}[]; busy: boolean; more?: () => void; change: (value: string | undefined) => void;
}) {
  const { t } = useText();
  return <div className="report-picker">
    <Field label={label}>
      <select value={selected ?? ''} disabled={!options.length && !selected} onChange={event => change(event.target.value || undefined)}>
        <option value="">{placeholder}</option>
        {selected && !options.some(({id}) => id === selected) && <option value={selected}>{unavailable}</option>}
        {options.map(({id, name}) => <option key={id} value={id}>{name}</option>)}
      </select>
    </Field>
    {more && <button type="button" className="btn" onClick={more} disabled={busy}>{t('workspace.more')}</button>}
  </div>;
}

const extraGroupingLabels = {
  fixVersions: 'releases.fixVersions',
  affectedVersions: 'releases.affectedVersions',
  component: 'components.field',
  reporter: 'issues.field.author',
  resolution: 'workflow.resolution',
  project: 'issues.field.project',
} as const satisfies Record<typeof additionalReportGroupFields[number], MessageKey>;
function GroupFieldPicker({value, fieldNames, change}: {
  value: ReportGroupField; fieldNames: Record<string, string>; change: (field: ReportGroupField) => void;
}) {
  const {t, locale} = useText();
  const custom = Object.entries(fieldNames).flatMap(([name, label]) => {
    const field = customStatisticsFieldSchema.safeParse(name);
    return field.success ? [{field: field.data, label}] : [];
  }).sort((a, b) => a.label.localeCompare(b.label, locale));
  return <Field label={t('dashboard.field')}>
    <select value={value} onChange={event => change(reportGroupFieldSchema.parse(event.target.value))}>
      {dashboardFields.map(field => <option key={field} value={field}>{statisticsFieldLabel(t, field)}</option>)}
      {additionalReportGroupFields.map(field => <option key={field} value={field}>{t(extraGroupingLabels[field])}</option>)}
      {value.startsWith('cf[') && !fieldNames[value] && <option value={value}>{t('dashboard.customField')}</option>}
      {custom.map(({field, label}) => <option key={field} value={field}>{label}</option>)}
    </select>
  </Field>;
}

type ParamChanges = Record<string, string | string[] | undefined>;

export function Reports() {
  const { project, base } = useOutletContext<{ project: Project; base: string }>();
  const { user } = useSession();
  const { t } = useText();
  const [params, setParams] = useSearchParams();
  const demo = useDemoMode();
  const selectedKind = params.get('kind');
  const saved = !demo && selectedKind === 'saved';
  const extensions = demo ? [] : reportExtensions.filter(({permission}) => !permission || (project.readActions ?? project.actions).includes(permission));
  const boardExtensions = extensions.filter(panel => !panel.projectScoped);
  const projectExtensions = extensions.filter(panel => panel.projectScoped);
  const extended = extensions.find(({kind}) => kind === selectedKind);
  const kind = validKind(selectedKind) && (!demo || demoReportGroups[0].kinds.includes(selectedKind)) ? selectedKind : 'burndown';
  const reportGroup = extended || saved ? undefined : (demo ? demoReportGroups : reportGroups).find(({kinds}) => kinds.some(value => value === kind));
  const tableView = params.get('view') === 'table';
  const unit = params.get('unit') ?? (kind === 'epicReport' ? 'issues' : 'board');
  const sprintReport = !extended && (kind === 'sprint' || kind === 'burndown' || kind === 'burnup');
  const sprintBoard = sprintReport || kind === 'velocity' || kind === 'epicReport' || kind === 'epicBurndown' || kind === 'releaseBurndown';
  const calendar = calendarKinds.has(kind);
  const dateReport = calendar || kind === 'flow' || kind === 'control';
  const statistics = kind === 'distribution' || kind === 'matrix' || kind === 'groupBy';
  const unitReport = kind === 'burndown' || kind === 'burnup' || kind === 'epicReport' || kind === 'epicBurndown' ||
    kind === 'releaseBurndown' || kind === 'versionReport';
  const needEpic = kind === 'epicReport' || kind === 'epicBurndown';
  const needVersion = kind === 'releaseBurndown' || kind === 'versionReport';
  const field = (kind === 'groupBy' ? reportGroupFieldSchema : dashboardFieldSchema).safeParse(params.get('field'));
  const first = dashboardFieldSchema.safeParse(params.get('first'));
  const second = dashboardFieldSchema.safeParse(params.get('second'));
  const interval = reportIntervalSchema.safeParse(params.get('interval') ?? 'day');
  const releaseMarkers = reportReleaseMarkerSchema.safeParse(params.get('versions'));
  const dateField = reportDateFieldSchema.safeParse(params.get('dateField') ?? 'created');
  const customFields = usePages<CustomFieldDefinition>(statistics || kind === 'timeSince' ? projectFields(project.id) : null);
  const fieldNames = Object.fromEntries(customFields.items.map(({id, name}) => ['cf[' + id + ']', name]));
  const customDates = customFields.items.filter(({kind}) => kind === 'date' || kind === 'datetime')
    .map(({id, name}) => ({id: 'cf[' + id + ']', name}));
  const epicId = demo ? undefined : params.get('epicId') ?? undefined;
  const versionId = demo ? undefined : params.get('versionId') ?? undefined;
  const quickFilters = params.getAll('quickFilterId');
  const filterId = demo ? undefined : params.get('filterId') ?? undefined;

  const [boardRevision, refreshBoards] = useState(0);
  const [sprintRevision, refreshSprints] = useState(0);
  const [reportRevision, refreshReport] = useState(0);
  const pending = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(pending.current), []);

  const canViewBoard = project.actions.includes('board.view');
  const browseBoards = canViewBoard && !saved && !extended?.projectScoped;
  const boards = useBoardPages<BoardSummary>(browseBoards ? projectBoardsPath(project.id) : null, boardRevision);
  const boardParam = params.get('board');
  const requestedBoard = boardIdSchema.safeParse(boardParam);
  const storedBoard = boardParam
    ? boards.items.find(row => row.id === boardParam)
    : (sprintBoard ? boards.items.find(row => row.kind === 'scrum') : undefined) ?? boards.items[0];
  const lookupId = storedBoard?.id ?? (requestedBoard.success ? requestedBoard.data : undefined);
  const boardLookup = useBoardResource<Board>(browseBoards && lookupId ? boardPath(lookupId) : null, boardRevision);
  const details = boardLookup.data ?? undefined;
  const board = storedBoard ?? (details && (details.projectId === project.id ||
    details.location?.kind === 'project' && details.location.id === project.id ||
    details.statuses.some(({projectId}) => projectId === project.id)) ? details : undefined);
  const timeZone = details?.presentation?.calendar?.timeZone ?? user?.timeZone ?? 'UTC';
  const defaults = defaultReportRange(timeZone);
  const from = params.get('from') ?? defaults.from;
  const to = params.get('to') ?? defaults.to;
  const backlogAvailable = board?.kind === 'scrum' || details?.columns.some(column => column.backlog);
  const boardUrl = board ? base + '/boards?' + new URLSearchParams({board: board.id}) : undefined;
  useAgileNavigation(backlogAvailable && boardUrl ? boardUrl + '&view=backlog' : undefined, boardUrl);
  const boardError = boards.error ?? boardLookup.error ??
    (details && !board ? 'NOT_FOUND' : boardParam && !requestedBoard.success ? 'INVALID_INPUT' : undefined);
  const showSprints = sprintReport && board?.kind === 'scrum';
  const sprints = useBoardSprints(showSprints ? board.id : undefined, sprintRevision + boardRevision);
  const defaultSprint = sprints.items.find(row => row.status === 'active') ??
    [...sprints.items].reverse().find(row => row.status === 'completed') ?? sprints.items[0];
  const sprintId = params.get('sprint') ?? defaultSprint?.id;

  const epics = useBoardEpics(!demo && !saved ? board?.id : undefined, reportRevision + boardRevision);
  const epicOptions = epics.items.map(({id, key, title, epicName}) => ({id, name: key + ' — ' + (epicName || title)}));
  const mappedIds = new Set(details?.statuses.map(status => status.projectId));
  const projectChoices = usePages<Project>(details?.filterId && !extended ? '/projects' : null, boardRevision);
  const versionProjects = [project, ...projectChoices.items.filter(row => row.id !== project.id &&
    mappedIds.has(row.id) && row.actions.includes('report.view'))];
  const versionProjectId = versionProjects.find(row => row.id === params.get('versionProject'))?.id ?? project.id;
  const versions = useBoardPages<ReleaseVersionOption>(!demo && board && !extended && !saved
    ? projectVersionsPath(versionProjectId) + '/options' : null, reportRevision + boardRevision);
  const showSavedFilter = !demo && !extended && !saved && (kind === 'groupBy' || !!filterId);
  const savedFilters = usePages<QuerySavedFilter>(board && showSavedFilter ? '/query/filters' : null);
  const missingSubject = (sprintReport && !sprintId) || (needEpic && !epicId) || (needVersion && !versionId);
  const query = reportQuerySchema.safeParse({
    kind,
    ...(dateReport ? {from, to} : {}),
    ...(calendar && interval.success ? {interval: interval.data} : {}),
    ...(kind === 'timeSince' && dateField.success ? {dateField: dateField.data} : {}),
    ...(kind === 'createdResolved' && params.get('cumulative') === 'true' ? {cumulative: 'true'} : {}),
    ...(kind === 'createdResolved' && params.get('unresolved') === 'true' ? {unresolved: 'true'} : {}),
    ...(kind === 'createdResolved' && releaseMarkers.success ? {versions: releaseMarkers.data} : {}),
    ...(sprintReport ? {sprintId} : {}),
    ...(unitReport ? {unit} : {}),
    ...(quickFilters.length ? {quickFilterId: quickFilters} : {}),
    ...(epicId ? {epicId} : {}),
    ...(filterId ? {filterId} : {}),
    ...(versionId ? {versionId} : {}),
    ...(kind === 'distribution' || kind === 'groupBy' ? {field: field.success ? field.data : 'status'} : {}),
    ...(kind === 'matrix' ? {first: first.success ? first.data : 'status', second: second.success ? second.data : 'priority'} : {}),
  });
  const reportPath = !saved && !extended && board && query.success && (!sprintBoard || board.kind === 'scrum')
    ? boardPath(board.id) + '/reports' : null;
  const path = reportPath && query.success ? queryPath(reportPath, query.data) : null;
  const reportQuery = path ? new URLSearchParams(path.includes('?') ? path.slice(path.indexOf('?') + 1) : '') : null;
  const report = useBoardResource<Exclude<ProjectReport, WorklogReport>>(path, reportRevision);
  function groupIssuePath(value: string | null) {
    if (!path || kind !== 'groupBy') return null;
    const [endpoint, filters] = path.split('?');
    const next = new URLSearchParams(filters);
    next.delete('kind');
    if (value !== null) next.set('value', value);
    return endpoint + '/group-issues?' + next;
  }
  const contextError = boardError ?? sprints.error;
  const error = contextError ?? report.error ?? epics.error ?? versions.error ?? projectChoices.error ?? savedFilters.error ??
    (!extended && !saved && !missingSubject && !query.success ? 'INVALID_INPUT' : undefined);

  function queueRefresh() {
    if (pending.current !== undefined) return;
    pending.current = setTimeout(() => {
      pending.current = undefined;
      refreshReport(value => value + 1);
    }, 800);
  }
  useBoardProjectEvents(browseBoards ? project.id : undefined, details, event => {
    const effect = boardEventEffect(event, board?.id, !!details?.filterId || board?.kind === 'scrum');
    if (effect === 'settings' || effect === 'reload') refreshBoards(value => value + 1);
    if (effect === 'sprint') refreshSprints(value => value + 1);
    if (effect || (details?.filterId || quickFilters.length) && isBoardFilterCommentEvent(event)) queueRefresh();
  }, () => {
    refreshBoards(value => value + 1);
    queueRefresh();
  });

  function withParams(values: ParamChanges) {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(values)) {
      next.delete(key);
      if (Array.isArray(value)) value.forEach(item => next.append(key, item));
      else if (value !== undefined) next.set(key, value);
    }
    return next;
  }
  const selectKind = (value:string) => ({pathname:base+'/reports',search:withParams({kind:value}).toString()});
  const mobileKinds = reportGroup?.kinds.map(value => ({value, label: t(`report.${value}`)})) ??
    (extended ? (extended.projectScoped ? projectExtensions : boardExtensions).map(item => ({value: item.kind, label: t(item.label)})) : []);

  return (
    <section className="reports-page">
      {!demo && project.actions.includes('issue.view') && <ProjectInsights key={project.id} projectId={project.id} />}
      <div className="report-navigation">
        {!demo && <nav className="report-nav" aria-label={t('report.categories')}>
          {reportGroups.map(({kinds, label}) => (
            <Link key={label} to={selectKind(kinds[0])}
              aria-current={reportGroup && label === reportGroup.label ? 'true' : undefined}>
              {t(`report.${label}`)}
            </Link>
          ))}
          {boardExtensions[0] && <Link to={selectKind(boardExtensions[0].kind)} aria-current={extended && !extended.projectScoped ? 'true' : undefined}>
            {t('report.worklogReports')}
          </Link>}
          {projectExtensions.map(({kind: value, label}) => (
            <Link key={value} to={selectKind(value)} aria-current={value === extended?.kind ? 'page' : undefined}>{t(label)}</Link>
          ))}
          <Link to={selectKind('saved')} aria-current={saved ? 'page' : undefined}>{t('report.savedReports')}</Link>
        </nav>}
        {!!mobileKinds.length && <div className="report-kind-mobile">
          <Field label={t('report.choose')}>
            <select value={extended?.kind ?? kind} onChange={event => setParams(withParams({kind: event.target.value}))}>
              {mobileKinds.map(({value, label}) => <option key={value} value={value}>{label}</option>)}
            </select>
          </Field>
        </div>}
        {reportGroup && <nav className="report-nav report-nav-kinds" aria-label={t('report.choose')}>
          {reportGroup.kinds.map(value => (
            <Link key={value} to={selectKind(value)} aria-current={value === kind ? 'page' : undefined}>{t(`report.${value}`)}</Link>
          ))}
        </nav>}
        {extended && !extended.projectScoped && <nav className="report-nav report-nav-kinds" aria-label={t('report.choose')}>
          {boardExtensions.map(({kind: value, label}) => (
            <Link key={value} to={selectKind(value)} aria-current={value === extended.kind ? 'page' : undefined}>{t(label)}</Link>
          ))}
        </nav>}
      </div>
      {saved ? <SavedReports project={project} /> : extended?.projectScoped
        ? <extended.Component project={project} revision={reportRevision} />
        : !canViewBoard ? <Notice error="FORBIDDEN" /> : <>
        <div className="report-toolbar">
          {!demo && <SubjectPicker label={t('report.board')} placeholder={t('report.board')} unavailable={t('report.board')}
            selected={board?.id} options={board && !boards.items.some(row => row.id === board.id) ? [board, ...boards.items] : boards.items}
            busy={boards.busy} more={boards.hasMore ? boards.more : undefined}
            change={value => setParams(withParams({
              board: value, sprint: undefined, epicId: undefined, versionId: undefined, versionProject: undefined, quickFilterId: undefined,
            }))} />}
          {showSprints && <SubjectPicker label={t('report.sprintFilter')} placeholder={t('report.sprintFilter')}
            unavailable={t('report.sprintFilter')} selected={sprintId} options={sprints.items}
            busy={sprints.busy} more={sprints.hasMore ? sprints.more : undefined}
            change={value => setParams(withParams({sprint: value}))} />}
          {unitReport && <Field label={t('report.unit')}>
            <select value={unit} onChange={event => setParams(withParams({unit: event.target.value}))}>
              <option value="board">{t('report.boardEstimate')}</option>
              <option value="points">{t('report.points')}</option>
              <option value="issues">{t('report.issues')}</option>
            </select>
          </Field>}
          {!demo && board && <SubjectPicker label={t('report.epicFilter')} placeholder={t(needEpic ? 'report.epicFilter' : 'report.allEpics')}
            unavailable={t('report.unavailableEpic')} selected={epicId} options={epicOptions}
            busy={epics.busy} more={epics.hasMore ? epics.more : undefined}
            change={value => setParams(withParams({epicId: value}))} />}
          {!demo && board && !extended && [...mappedIds].some(id => id && id !== project.id) && <SubjectPicker label={t('report.versionProject')} placeholder={t('report.versionProject')}
            unavailable={t('report.versionProject')} selected={versionProjectId} options={versionProjects}
            busy={projectChoices.busy} more={projectChoices.hasMore ? projectChoices.more : undefined}
            change={value => setParams(withParams({versionProject: value, versionId: undefined}))} />}
          {!demo && board && !extended && <SubjectPicker label={t('report.versionFilter')} placeholder={t(needVersion ? 'report.versionFilter' : 'report.allVersions')}
            unavailable={t('report.unavailableVersion')} selected={versionId} options={versions.items}
            busy={versions.busy} more={versions.hasMore ? versions.more : undefined}
            change={value => setParams(withParams({versionId: value}))} />}
          {dateReport && !extended && <RangeFields key={from + '/' + to} from={from} to={to}
            grouping={calendar && interval.success ? interval.data : undefined}
            onApply={range => setParams(withParams(range))} />}
          {calendar && <Field label={t('report.interval')}>
            <select value={interval.success ? interval.data : 'day'} onChange={event => setParams(withParams({interval: event.target.value}))}>
              {reportIntervalSchema.options.map(value => <option key={value} value={value}>{t(`report.interval.${value}`)}</option>)}
            </select>
          </Field>}
          {kind === 'timeSince' && <div className="report-picker">
            <Field label={t('report.dateField')}>
              <select value={dateField.success ? dateField.data : 'created'} onChange={event => setParams(withParams({dateField: event.target.value}))}>
                {reportDateFields.map(value => <option key={value} value={value}>{t(dateFieldLabels[value])}</option>)}
                {dateField.success && dateField.data.startsWith('cf[') && !customDates.some(({id}) => id === dateField.data) &&
                  <option value={dateField.data}>{t('dashboard.customField')}</option>}
                {customDates.map(({id, name}) => <option key={id} value={id}>{name}</option>)}
              </select>
            </Field>
            {customFields.hasMore && <button type="button" className="btn" onClick={customFields.more} disabled={customFields.busy}>
              {t('workspace.more')}
            </button>}
          </div>}
          {kind === 'createdResolved' && <>
            <label className="report-checkbox">
              <input type="checkbox" checked={params.get('cumulative') === 'true'}
                onChange={event => setParams(withParams({cumulative: event.target.checked ? 'true' : undefined}))} />
              {t('report.cumulative')}
            </label>
            <button className="btn report-trend-toggle" type="button" aria-pressed={params.get('unresolved') === 'true'}
              onClick={() => setParams(withParams({unresolved: params.get('unresolved') === 'true' ? undefined : 'true'}))}>
              {t('report.unresolvedTrend')}
            </button>
            <Field label={t('report.releaseMarkers')}>
              <select className="report-release-select" value={releaseMarkers.success ? releaseMarkers.data : 'none'}
                onChange={event => setParams(withParams({versions: event.target.value}))}>
                {reportReleaseMarkerSchema.options.map(mode =>
                  <option key={mode} value={mode}>{t(`report.releaseMarkers.${mode}`)}</option>)}
              </select>
            </Field>
          </>}
          {showSavedFilter && <SubjectPicker label={t('report.savedFilter')} placeholder={t('report.allMatchingIssues')}
            unavailable={t('report.unavailableFilter')} selected={filterId} options={savedFilters.items}
            busy={savedFilters.busy} more={savedFilters.hasMore ? savedFilters.more : undefined}
            change={value => setParams(withParams({filterId: value}))} />}
          {statistics && query.success && <div className="report-picker">
            {query.data.kind === 'groupBy' && <GroupFieldPicker fieldNames={fieldNames} value={query.data.field}
              change={value => setParams(withParams({field: value}))} />}
            {query.data.kind === 'distribution' && <StatisticsField label={t('dashboard.field')} fieldNames={fieldNames}
              value={query.data.field} change={value => setParams(withParams({field: value}))} />}
            {query.data.kind === 'matrix' && <>
              <StatisticsField label={t('dashboard.firstField')} fieldNames={fieldNames} value={query.data.first}
                change={value => setParams(withParams({first: value}))} />
              <StatisticsField label={t('dashboard.secondField')} fieldNames={fieldNames} value={query.data.second}
                change={value => setParams(withParams({second: value}))} />
            </>}
            {customFields.hasMore && <button type="button" className="btn" onClick={customFields.more} disabled={customFields.busy}>
              {t('workspace.more')}
            </button>}
          </div>}
          {!!(details?.quickFilters.length || quickFilters.length) && <div className="report-quick-filters" role="group" aria-label={t('report.quickFilters')}>
            {details?.quickFilters.map(({id, name}) => {
              const pressed = quickFilters.includes(id);
              return <button key={id} className="btn" type="button" aria-pressed={pressed}
                onClick={() => setParams(withParams({
                  quickFilterId: pressed ? quickFilters.filter(value => value !== id) : [...quickFilters, id],
                }))}>{name}</button>;
            })}
            {quickFilters.length > 0 && <button type="button" className="text-btn"
              onClick={() => setParams(withParams({quickFilterId: undefined}))}>{t('boards.viewClearFilters')}</button>}
          </div>}
          {!demo && reportPath && reportQuery && report.data && !error && <AnalyticsExport path={reportPath + '/export'} query={reportQuery} />}
        </div>
        <Notice error={error} />
        {board && extended && !extended.projectScoped && !contextError && <extended.Component project={project} boardId={board.id} revision={reportRevision} />}
        {report.data && !contextError && <ReportContent key={report.data.kind === 'groupBy' ? path : report.data.kind}
          report={report.data} tableView={tableView} timeZone={timeZone} groupIssuePath={groupIssuePath} reportRevision={reportRevision}
          onView={table => setParams(withParams({view: table ? 'table' : undefined}))} />}
        {!error && !report.data && (!extended || !board) && (
          path || !boards.loaded || (boardParam && !board) || (showSprints && !sprints.loaded) ||
            (needEpic && !epics.loaded) || (needVersion && !versions.loaded) ? <Loading />
            : <p className="report-empty">{t(!board ? 'report.emptyBoards'
              : sprintBoard && board.kind !== 'scrum' ? 'report.sprintOnly'
              : showSprints ? 'report.emptySprints'
              : needEpic ? (epicOptions.length ? 'report.chooseEpic' : 'report.noEpics')
              : needVersion ? (versions.items.length ? 'report.chooseVersion' : 'report.noVersions')
              : 'report.empty')}</p>
        )}
      </>}
    </section>
  );
}
