import {useEffect, useState} from 'react';
import {createPortal} from 'react-dom';
import {useOutletContext} from 'react-router-dom';
import {issueHierarchyLevel, type Project, type TimelineRow, type TimelineSnapshot} from '@taskcup/shared';
import {useProjectEvents} from '../../realtime';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {EmptyState, Loading, Notice} from '../../ui/components';
import {zonedDateTime} from '../../ui/DateTimeInput';
import {Icon} from '../../ui/icon';
import {codeOf, useTask} from '../../ui/hooks';
import {useSiteFeature} from '../admin-settings/presentation';
import {useDemoMode} from '../demo/Demo';
import {useDelayed, useIssueOptions} from '../issues/api';
import {useTimeline} from './api';
import {defaultFilters, defaultView, TimelineFilterPanel, TimelinePeriod, TimelineScaleControl, TimelineViewMenu} from './TimelineControls';
import {
  TimelineDateDialog, TimelineDependencyCreate, TimelineDependencyDetail, TimelineInlineCreator, saveTimelineDates,
} from './TimelineDialogs';
import {TimelineGantt} from './Gantt';
import {
  shiftTimelineWindow, timelineWindow,
  type TimelineDates, type TimelineLayoutInput, type TimelineScale,
} from './calendar';
import {downloadTimelineImage, timelineImage} from './export';

type Dependency = TimelineSnapshot['dependencies'][number];
type Dialog =
  | {kind: 'dates'; row: TimelineRow}
  | {kind: 'addDependency'; source?: TimelineRow; target?: TimelineRow}
  | {kind: 'dependency'; dependencies: readonly Dependency[]; parentKey?: string};

export function TimelinePage() {
  const {project} = useOutletContext<{project: Project}>();
  return <ProjectTimeline key={project.id} project={project} />;
}

function ProjectTimeline({project}: {project: Project}) {
  const {t} = useText();
  const {user} = useSession();
  const today = zonedDateTime(new Date().toISOString(), user?.timeZone ?? 'UTC').day;
  const [anchor, setAnchor] = useState(today);
  const [focusTodayToken, setFocusTodayToken] = useState(0);
  const [scale, setScale] = useState<TimelineScale>('months');
  const [filter, setFilter] = useState(defaultFilters);
  const [showFilters, setShowFilters] = useState(false);
  const [view, setView] = useState(defaultView);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [dialog, setDialog] = useState<Dialog>();
  const [parent, setParent] = useState<TimelineRow | null>(null);
  const [revision, setRevision] = useState(0);
  const [accessRevision, setAccessRevision] = useState(0);
  const task = useTask();
  const options = useIssueOptions(project.id);
  const linksEnabled = useSiteFeature('links');
  const demo = useDemoMode();
  const canCreate = !demo && !project.archived && project.actions.includes('issue.create');
  const canManageLinks = !demo && !project.archived && project.actions.includes('link.manage');
  const canReadSprints = (project.readActions ?? project.actions).includes('board.view');
  const range = timelineWindow(anchor, scale);
  const label = useDelayed(filter.label.trim());
  const query = new URLSearchParams({from: range.start, to: range.end, limit: '50'});
  const levels = new Map([[1, t('timeline.filterEpic')]]);
  const typeLevels = new Set<number>();
  for (const type of options.data?.types ?? []) {
    const level = issueHierarchyLevel(type);
    typeLevels.add(level);
    if (level > 1) {
      const names = levels.get(level);
      levels.set(level, names ? names + ' / ' + type.name : type.name);
    }
  }
  const explicitLevel = view.hierarchyLevel !== undefined && levels.has(view.hierarchyLevel) ? view.hierarchyLevel : undefined;
  const level = explicitLevel ?? Math.max(...levels.keys());
  if (explicitLevel !== undefined) query.set('level', String(explicitLevel));
  if (view.scheduleBySprint !== undefined && canReadSprints) query.set('scheduleBySprint', String(view.scheduleBySprint));
  if (filter.statusId) query.set('statusId', filter.statusId);
  if (filter.epic) query.set('epicId', filter.epic.id);
  if (filter.assigneeId) query.set('assigneeId', filter.assigneeId);
  if (label) query.set('label', label);
  if (!filter.completed) query.set('completed', 'false');
  const filtered = !!(filter.statusId || filter.epic || filter.assigneeId || filter.label.trim() || !filter.completed);
  const result = useTimeline(project.id, query, revision, accessRevision);
  const snapshot = result.snapshot;
  const scheduleBySprint = canReadSprints && snapshot?.childScheduling !== 'off' &&
    (view.scheduleBySprint ?? (snapshot?.childScheduling === 'sprints'));
  const layout: TimelineLayoutInput<TimelineRow> = {
    rows: snapshot?.items ?? [],
    dependencies: snapshot?.dependencies ?? [],
    sprints: snapshot?.sprints ?? [],
    releases: snapshot?.releases ?? [],
    start: range.start, days: range.days, scale, today, collapsed, ...view, scheduleBySprint,
    childScheduling: snapshot?.childScheduling,
  };
  function refresh() {setRevision(value => value + 1);}
  function refreshAccess() {
    setDialog(undefined);
    setParent(null);
    setAccessRevision(value => value + 1);
  }
  useProjectEvents(project.id, event => {
    if (event.type === 'timeline.settings.changed' || event.type.startsWith('board.') ||
        event.type === 'query.filters.changed') {
      refreshAccess();
      return;
    }
    if (event.type === 'issue.created' || event.type === 'issue.updated' || event.type === 'issue.deleted' ||
        event.type.startsWith('issue.link.') || event.type.startsWith('issue-ops.') ||
        event.type === 'sprint.changed' || event.type.startsWith('releases.')) refresh();
    if (event.type === 'workflow.published' || event.type === 'issue-config.project.changed' ||
        event.type === 'teams.hierarchy.changed') {
      options.refresh();
      refresh();
    }
  }, () => {
    refreshAccess();
    setFilter(previous => previous.epic ? {...previous, epic: null} : previous);
    options.refresh();
  });

  function toggle(id: string) {
    setCollapsed(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  function editDates(row: TimelineRow, dates?: TimelineDates) {
    if (task.busy || project.archived || !row.canEditDates) return;
    if (!dates) {
      setDialog({kind: 'dates', row});
      return;
    }
    void task.run(async () => {
      try {
        await saveTimelineDates(project.id, row, dates);
      } catch (cause) {
        if (['ISSUE_EDIT_STALE','ISSUE_MOVE_STALE','FORBIDDEN','NOT_FOUND'].includes(codeOf(cause))) refresh();
        throw cause;
      }
      refresh();
    }, 'timeline.dateSaved');
  }
  function saved() {
    setDialog(undefined);
    refresh();
  }

  return <section className="timeline-page" aria-labelledby="timeline-title">
    <header className="timeline-heading">
      <h1 id="timeline-title">{t('timeline.title')}</h1>
      <TimelineExport layout={layout} ready={!!snapshot && !result.busy} project={project} />
    </header>
    <div className="timeline-toolbar" role="group" aria-label={t('timeline.toolbar')}>
      <TimelinePeriod {...range} shift={value => setAnchor(anchor => shiftTimelineWindow(anchor, scale, value))}
        focusToday={() => {setAnchor(today); setFocusTodayToken(token => token + 1);}} />
      <div className="timeline-display">
        <TimelineScaleControl scale={scale} change={setScale} />
        <button className="btn" type="button" aria-expanded={showFilters} aria-controls="timeline-filter-panel"
          onClick={() => setShowFilters(value => !value)}>
          <Icon name="settings" />{t('timeline.filters')}{filtered && <span className="timeline-filter-dot" aria-hidden="true" />}
        </button>
        <TimelineViewMenu view={view} change={setView} sprintsAllowed={canReadSprints}
          scheduleAllowed={canReadSprints && !!snapshot && snapshot.childScheduling !== 'off'} scheduleBySprint={scheduleBySprint}
          levels={levels} level={level} />
        {canManageLinks && linksEnabled && <button className="btn" type="button" onClick={() => setDialog({kind: 'addDependency'})}>
          <Icon name="link" />{t('timeline.dependencyCreate')}
        </button>}
      </div>
    </div>
    <div id="timeline-filter-panel" hidden={!showFilters}>
      {showFilters && <TimelineFilterPanel projectId={project.id} options={options.data} filter={filter} change={setFilter} />}
    </div>
    <Notice error={result.error ?? options.error ?? task.error} success={task.success} />
    {result.error && <div><button type="button" className="btn" onClick={refresh}>{t('workspace.retry')}</button></div>}
    {!snapshot && !result.error && <Loading />}
    {snapshot && <>
      <TimelineGantt {...layout}
        focusTodayToken={focusTodayToken}
        onToggle={toggle}
        onEditDates={!demo && !project.archived ? editDates : undefined}
        onDependency={dependency => setDialog({kind: 'dependency', dependencies: [dependency]})}
        onCollapsedDependencies={(row, dependencies) => setDialog({kind: 'dependency', dependencies, parentKey: row.key})}
        onDependencyCreate={canManageLinks && linksEnabled ? (source, target) => setDialog({kind: 'addDependency', source, target}) : undefined}
        onCreateChild={canCreate ? setParent : undefined}
        canCreateChild={row => row.hierarchyLevel > 0 && typeLevels.has(row.hierarchyLevel - 1)} />
      {!snapshot.items.length && <EmptyState icon="calendar"
        title={t(filtered ? 'timeline.emptyFiltered' : 'timeline.emptyTitle')}
        hint={t(filtered ? 'timeline.emptyFilteredHint' : canCreate ? 'timeline.emptyWrite' : 'timeline.emptyRead')}>
        {filtered && <button type="button" className="btn" onClick={() => setFilter(defaultFilters)}>{t('timeline.resetFilters')}</button>}
      </EmptyState>}
      {snapshot.nextCursor && !result.error && <div className="timeline-more">
        <button type="button" className="btn" disabled={result.busy} onClick={result.more}>{t('workspace.more')}</button>
      </div>}
    </>}
    {canCreate && options.data && <TimelineInlineCreator project={project} options={options.data} level={level} parent={parent}
      cancel={() => setParent(null)} created={() => {
        if (parent) setCollapsed(value => new Set([...value].filter(id => id !== parent.id)));
        refresh();
      }} />}
    {dialog?.kind === 'dates' && !project.archived &&
      <TimelineDateDialog projectId={project.id} row={dialog.row} close={() => setDialog(undefined)} saved={saved} reload={refresh} />}
    {dialog?.kind === 'addDependency' && canManageLinks && linksEnabled && <TimelineDependencyCreate projectId={project.id}
      initialSource={dialog.source} initialTarget={dialog.target} close={() => setDialog(undefined)} saved={saved} />}
    {dialog?.kind === 'dependency' && <TimelineDependencyDetail dependencies={dialog.dependencies} parentKey={dialog.parentKey} canRemove={canManageLinks}
      close={() => setDialog(undefined)} removed={saved} />}
  </section>;
}

function TimelineExport({layout, ready, project}: {layout: TimelineLayoutInput; ready: boolean; project: Project}) {
  const {t, locale} = useText();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [printUrl, setPrintUrl] = useState<string>();
  useEffect(() => {
    if (!printUrl) return;
    const afterPrint = () => setPrintUrl(undefined);
    window.addEventListener('afterprint', afterPrint);
    return () => {
      window.removeEventListener('afterprint', afterPrint);
      URL.revokeObjectURL(printUrl);
    };
  }, [printUrl]);
  async function output(print: boolean) {
    setBusy(true);
    setError(false);
    try {
      const blob = await timelineImage(layout, locale, {
        title: project.name + ' · ' + t('timeline.title'),
        work: t('timeline.chart.issues'),
        today: t('timeline.timelineToday'),
        sprint: t('timeline.chart.sprint'),
        release: t('timeline.chart.release'), quarter: fields => t('timeline.quarter', fields),
      }, print);
      if (print) setPrintUrl(URL.createObjectURL(blob));
      else downloadTimelineImage(blob, project.key + '-timeline-' + layout.start + '.png');
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  return <div className="timeline-export">
    <div className="timeline-export-actions">
      <button type="button" className="btn" disabled={!ready || busy} onClick={() => void output(false)}>
        <Icon name="download" />{t('timeline.exportImage')}
      </button>
      <button type="button" className="btn" disabled={!ready || busy || !!printUrl} onClick={() => void output(true)}>
        {t('timeline.exportPrint')}
      </button>
    </div>
    {error && <p className="notice error" role="alert">{t('timeline.exportFailed')}</p>}
    {printUrl && createPortal(<div className="timeline-print-sheet">
      <img src={printUrl} alt={t('timeline.title')} onLoad={() => requestAnimationFrame(() => window.print())}
        onError={() => {setError(true); setPrintUrl(undefined);}} />
    </div>, document.body)}
  </div>;
}
