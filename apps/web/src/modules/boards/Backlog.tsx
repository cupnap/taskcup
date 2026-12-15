import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { Board, BoardEpic, BoardIssue, BoardMove, BoardOverview, Sprint } from '@taskcup/shared';
import { useText, type MessageKey } from '../../i18n';
import { Loading, Notice } from '../../ui/components';
import { codeOf } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { BacklogDraftAction } from '../ai-drafts/BacklogDraft';
import { More } from '../issues/common';
import {BulkEntry, bulkSelectionLimit} from '../bulk/Selection';
import {projectFeatureEnabled} from '../projects/project-configuration';
import {
  assignBoardEpic, assignBoardVersion, createBoardIssue, type BoardProject, useBoardEpics, useBoardOverview, useBoardSprints, useBoardVersions,
} from './api';
import {InlineIssueCreate} from '../views/InlineCreate';
import {useBoardCardScope} from './board-access';
import {compareBoardRank} from './board-order';
import { useBoardMove } from './BoardMove';
import { BacklogGroup, type KeyboardRows } from './BacklogRows';
import { AgileIssuePanel, RankMoveStatus, useAgilePanelEscape, usePanelKey, usePresentationMode } from './board-keyboard';
import { useDeferredCommand, useKeyboardCommand } from '../keyboard/commands';
import {useBoardEstimate} from './board-estimation';
import { BacklogEpics } from './BacklogEpics';
import { SprintInsights } from './sprint-insights';
import { adjacentCardRange } from './board-order';
import { BacklogVersionDialog, BacklogVersions, BoardVersionEditor } from './BacklogVersions';
import { BacklogEpicDialog, BacklogMoveDialog, SprintActivation, SprintCompletion, SprintDeletion, SprintEditor } from './BacklogDialogs';
import type {
  BacklogAnchors, BacklogDestination, BacklogPlacement, BacklogSection, EpicPlacement,
} from './backlog-operations';
import './backlog.css';

export type BacklogProps = {
  board: Board;
  overview?: BoardOverview;
  project: BoardProject;
  canBulk?: boolean;
  readOnly?: boolean;
  revision: number;
  refresh: () => void;
};

type Dialog =
  | {kind: 'edit'; sprint?: Sprint}
  | {kind: 'start' | 'complete' | 'delete'; sprint: Sprint}
  | {kind: 'createVersion'}
  | {kind: 'move'; issues: BoardIssue[]; version: number; focusId?: string}
  | {kind: 'epic' | 'version'; issues: BoardIssue[]};
type Drag = {issues: BoardIssue[]; version: number};

const noSprint = {id: null, kind: 'sprint'} as const;
const placementLimit = 100;

function rankOrder(issues: BoardIssue[]) {
  return [...issues].sort(compareBoardRank);
}

export function Backlog({board, overview, project, canBulk = false, readOnly = false, revision, refresh}: BacklogProps) {
  const {t, number} = useText();
  const scrum = board.kind === 'scrum';
  const metric = useBoardEstimate(board.presentation?.estimation);
  const backlogColumn = board.columns.find(({backlog}) => backlog);
  const sprints = useBoardSprints(scrum ? board.id : undefined, revision, 'planned');
  const current = useBoardSprints(scrum ? board.id : undefined, revision, 'active');
  const epics = useBoardEpics(board.id, revision);
  const releases = projectFeatureEnabled(project,'releases');
  const versions = useBoardVersions(releases ? project.id : '', revision);
  const [showCompleted, setShowCompleted] = useState(false);
  const completed = useBoardSprints(scrum && showCompleted ? board.id : undefined, revision, 'completed');
  const active = current.items[0];
  const hasActive = !!active || !!overview?.activeSprintId;
  const canSprint = !readOnly && scrum && projectFeatureEnabled(project,'sprints') && project.actions.includes('sprint.manage');
  const cardScope = useBoardCardScope(board, project, revision, readOnly);
  const canRank = cardScope.any('board.rank');
  const canEditIssues = cardScope.any('issue.edit');
  const canManageVersions = !readOnly && releases && project.actions.includes('releases.manage');
  const maxSelection = canBulk ? bulkSelectionLimit : placementLimit;
  const canSelect = canRank || canEditIssues || canBulk;
  const canEditVersions = !readOnly && releases && project.actions.includes('issue.edit');
  const allAllow = (action: 'board.rank' | 'issue.edit', issues: BoardIssue[]) =>
    issues.length > 0 && issues.length <= placementLimit && issues.every(issue => cardScope.allows(action, issue));

  const [epicFilter, setEpicFilter] = useState<string>();
  const [chosenVersion, setChosenVersion] = useState<string>();
  const versionFilter = chosenVersion && chosenVersion !== 'none' && versions.loaded && !versions.hasMore
    && !versions.items.some(({id, archived}) => id === chosenVersion && !archived) ? undefined : chosenVersion;
  const filteredOverview = useBoardOverview(versionFilter || epicFilter ? board.id : null, {
    versionId: versionFilter, epicId: epicFilter,
  }, revision);
  const totals = versionFilter || epicFilter ? filteredOverview.data : overview;
  const [selected, setSelected] = useState<Map<string, BoardIssue>>(new Map());
  const selectionAnchor = useRef<string>(undefined);
  const [drag, setDrag] = useState<Drag>();
  const [dialog, setDialog] = useState<Dialog>();
  const [placement, setPlacement] = useState<BacklogPlacement>();
  const [epicPlacement, setEpicPlacement] = useState<EpicPlacement>();
  const [error, setError] = useState<string>();
  const [assigningVersion, setAssigningVersion] = useState(false);
  const [announcement, setAnnouncement] = useState<MessageKey>();
  const [rankRejected, setRankRejected] = useState(false);
  const moveIssues = useRef<BoardIssue[]>([]);
  const backlog = useRef<HTMLElement>(null);
  const pendingFocus = useRef<{id: string; target: BacklogSection}>(undefined);
  const [moveFocus, setMoveFocus] = useState<{id: string; target: BacklogSection}>();
  const move = useBoardMove(board, {
    refresh,
    optimistic(input) {
      const target = input.columnId
        ? {id: input.columnId, kind: 'column'} as const
        : {id: input.rankWithin?.sprintId ?? input.sprintId ?? null, kind: 'sprint'} as const;
      setPlacement({target, items: moveIssues.current, beforeId: input.beforeId, afterId: input.afterId});
    },
    commit(items) {
      setPlacement((pending) => pending && {...pending, items, committed: true});
      clearSelection();
      setAnnouncement('boards.backlog.ordered');
      setMoveFocus(pendingFocus.current);
      pendingFocus.current = undefined;
    },
    rollback() { setPlacement(undefined); },
  });
  const busy = move.pending || assigningVersion || (!!epicPlacement && !epicPlacement.committed);
  const keyboardRows = useRef<KeyboardRows>(new Map());
  const presentation = usePresentationMode();
  const [cursor, setCursor] = useState<string>();
  const [panelKey, showPanel] = usePanelKey();
  const panel = useRef<HTMLElement>(null);
  const deferred = useDeferredCommand();
  useEffect(() => {
    if (panelKey) panel.current?.focus();
    else deferred.cancel();
  }, [panelKey, deferred]);
  function rowLinks() {
    return Array.from(backlog.current?.querySelectorAll<HTMLElement>('.backlog-rows > .backlog-item > .backlog-row .backlog-issue-link') ?? []);
  }
  function focusedRow() {
    return document.activeElement?.closest<HTMLElement>('[data-backlog-issue]')?.dataset.backlogIssue;
  }
  function stepRow(offset: -1 | 1) {
    const links = rowLinks();
    const id = focusedRow();
    const current = links.findIndex(link => link.closest<HTMLElement>('[data-backlog-issue]')?.dataset.backlogIssue === id);
    links[current < 0 ? (offset > 0 ? 0 : links.length - 1) : current + offset]?.focus();
  }
  function sendRow(edge: 'top' | 'bottom') {
    const id = focusedRow() ?? cursor;
    const row = id ? keyboardRows.current.get(id) : undefined;
    if (!row || !cardScope.allows('board.rank', row.issue)) return;
    if (busy || move.isPending()) {
      setRankRejected(true);
      return;
    }
    setRankRejected(false);
    row.send(edge);
  }
  function selectedRow() {
    const id = focusedRow() ?? cursor;
    return id ? keyboardRows.current.get(id)?.issue : undefined;
  }
  function closePanel() {
    showPanel(undefined);
    requestAnimationFrame(() => rowLinks().find(link => link.closest<HTMLElement>('[data-backlog-issue]')?.dataset.backlogIssue === cursor)?.focus());
  }
  useAgilePanelEscape(panelKey, closePanel);
  useKeyboardCommand({id: 'backlog-details', label: t('keyboard.catalog.details'), keys: 't', group: 'navigation', hideInPalette: true,
    run: () => {
      if (panelKey) closePanel();
      else {
        const issue = selectedRow();
        if (issue) showPanel(issue.key);
      }
    }});
  useKeyboardCommand(!project.archived ? {
    id: 'backlog-assign-self', label: t('keyboard.catalog.assignToMe'), keys: 'i', group: 'navigation', hideInPalette: true,
    run: () => {
      if (!panelKey) {
        const issue = selectedRow();
        if (!issue || !cardScope.allows('issue.assign', issue)) return;
        showPanel(issue.key);
      }
      deferred.run('assign-issue-self');
    },
  } : undefined);
  useKeyboardCommand({id: 'backlog-next-issue', label: t('keyboard.catalog.nextIssue'), keys: 'j', group: 'navigation', hideInPalette: true,
    run: () => stepRow(1)});
  useKeyboardCommand({id: 'backlog-previous-issue', label: t('keyboard.catalog.previousIssue'), keys: 'k', group: 'navigation', hideInPalette: true,
    run: () => stepRow(-1)});
  useKeyboardCommand(canRank ? {id: 'backlog-send-top', label: t('keyboard.catalog.backlogTop'), keys: 's t', group: 'navigation',
    hideInPalette: true, run: () => sendRow('top')} : undefined);
  useKeyboardCommand(canRank ? {id: 'backlog-send-bottom', label: t('keyboard.catalog.backlogBottom'), keys: 's b', group: 'navigation',
    hideInPalette: true, run: () => sendRow('bottom')} : undefined);
  useEffect(() => {
    if (!busy && moveFocus?.target.kind === 'column' && moveFocus.target.id !== backlogColumn?.id)
      backlog.current?.focus();
  }, [busy, moveFocus, backlogColumn?.id]);
  const sourceIds = new Set(drag?.issues.map(({id}) => id));
  const unassigned: BacklogDestination = {section: noSprint, name: t('boards.backlog.title')};
  const scrumDestinations: BacklogDestination[] = [...current.items, ...sprints.items].map(({id, name}) => ({
    section: {id, kind: 'sprint'},
    name,
  }));
  const destinations: BacklogDestination[] = scrum
    ? [...scrumDestinations, unassigned]
    : board.columns.map(({id, name}) => ({section: {id, kind: 'column'}, name}));

  function clearTransient() {
    setAnnouncement(undefined);
    setError(undefined);
    move.clearError();
  }

  function clearSelection() {
    selectionAnchor.current = undefined;
    setSelected(new Map());
  }

  function setFilter(next?: string) {
    clearTransient();
    setEpicFilter(next);
    clearSelection();
  }
  function setVersionFilter(next?: string) {
    clearTransient();
    setChosenVersion(next);
    clearSelection();
  }
  function toggleSelection(issue: BoardIssue, items: BoardIssue[], extend: boolean) {
    clearTransient();
    const range = extend ? adjacentCardRange(items, selectionAnchor.current, issue.id) : undefined;
    if (!range) selectionAnchor.current = issue.id;
    setSelected((previous) => {
      const next = new Map(previous);
      if (!range && next.has(issue.id)) next.delete(issue.id);
      else for (const candidate of range ?? [issue]) {
        if (next.size >= maxSelection) break;
        if ((canBulk && cardScope.bulk(candidate)) || cardScope.allows('board.rank', candidate) || cardScope.allows('issue.edit', candidate))
          next.set(candidate.id, candidate);
      }
      return next;
    });
  }

  function rankIssues(issues: BoardIssue[], target: BacklogSection, anchors: BacklogAnchors, version = board.version, focusId?: string, rankOnly?: true) {
    if (busy || !allAllow('board.rank', issues)) return;
    clearTransient();
    const ordered = rankOrder(issues);
    moveIssues.current = ordered;
    pendingFocus.current = focusId ? {id: focusId, target} : undefined;
    const destination: Partial<BoardMove> = rankOnly ? {
      ...(target.kind === 'column' ? {columnId: target.id} : {}),
      rankWithin: {
        statusIds: ordered.map(({statusId}) => statusId),
        ...(target.kind === 'sprint' ? {sprintId: target.id} : {}),
      },
    } : target.kind === 'column' ? {columnId: target.id} : {sprintId: target.id};
    void move.run({...destination, version, issueIds: ordered.map(({id}) => id), ...anchors});
  }

  async function assignEpic(issues: BoardIssue[], epic: BoardEpic | null) {
    if (busy || !allAllow('issue.edit', issues)) return;
    clearTransient();
    const optimistic = {
      items: issues, id: epic?.id ?? null, name: epic?.epicName ?? epic?.title ?? null, color: epic?.epicColor ?? null,
    };
    setEpicPlacement(optimistic);
    try {
      await assignBoardEpic(board.id, {issueIds: issues.map(({id}) => id), epicId: epic?.id ?? null});
      setEpicPlacement({...optimistic, committed: true});
      clearSelection();
      setAnnouncement('boards.backlog.epicAssigned');
    } catch (cause) {
      setEpicPlacement(undefined);
      setError(codeOf(cause));
    } finally {
      refresh();
    }
  }

  async function assignVersion(issues: BoardIssue[], versionId: string | null) {
    if (busy || !issues.length || issues.length > placementLimit || !issues.every(cardScope.version)) return;
    clearTransient();
    setAssigningVersion(true);
    try {
      await assignBoardVersion(board.id, {issueIds: issues.map(({id}) => id), versionId});
      clearSelection();
      setAnnouncement('boards.versions.assigned');
    } catch (cause) {
      setError(codeOf(cause));
    } finally {
      setAssigningVersion(false);
      refresh();
    }
  }

  function openMove(issues: BoardIssue[], focusId = issues[0]?.id) {
    clearTransient();
    setDialog({kind: 'move', issues, focusId, version: board.version});
  }
  function openEpic(issues: BoardIssue[]) {
    clearTransient();
    setDialog({kind: 'epic', issues});
  }

  function openVersion(issues: BoardIssue[]) {
    clearTransient();
    setDialog({kind: 'version', issues});
  }

  const group = {
    board, cardScope, metric, revision, epicFilter, versionFilter, estimation:projectFeatureEnabled(project,'estimation'), placement, epicPlacement, selected, busy, canRank, moveFocus,
    canBulk, placementLimit, selectionLimit:maxSelection,
    toggleSelection: canSelect ? toggleSelection : undefined,
    onMove: (issues: BoardIssue[], target: BacklogSection, anchors: BacklogAnchors, focusId?: string, rankOnly?: true) =>
      rankIssues(issues, target, anchors, board.version, focusId, rankOnly),
    keyboardRows: keyboardRows.current,
    onStaleRank: () => setError('BOARD_RANK_SELECTION_SCOPE'),
    onMoveDialog: openMove,
    onEpicDialog: openEpic,
    onVersionDialog: canEditVersions ? openVersion : undefined,
    inlineCreate: !readOnly && !project.archived && !!project.id && project.id === board.projectId && project.actions.includes('issue.create')
      ? (section: BacklogSection, updateCards: () => void) => {
        const sprintId = section.kind === 'sprint' ? section.id ?? undefined : undefined;
        const columnId = section.kind === 'column' ? section.id ?? undefined : undefined;
        if (sprintId && !project.actions.includes('board.rank')) return;
        if (columnId && !backlogColumn?.statusIds.length) return;
        return <InlineIssueCreate projectId={project.id}
          submit={fields => createBoardIssue(board.id, {...fields, version:board.version, sprintId, columnId})}
          created={() => {updateCards(); refresh();}} />;
      } : undefined,
    drag: {
      sourceIds,
      onDragStart: (issue: BoardIssue) => {
        setDrag({
          issues: selected.has(issue.id) && selected.size <= placementLimit ? [...selected.values()] : [issue],
          version: board.version,
        });
      },
      clearDrag: () => setDrag(undefined),
      onDrop: (target: BacklogSection, anchors: BacklogAnchors) => {
        setDrag(undefined);
        if (drag) rankIssues(drag.issues, target, anchors, drag.version);
      },
    },
  };

  function totalFor(sprintId: string | null) {
    if (!totals) return;
    return totals.backlog.find((entry) => entry.sprintId === sprintId) ?? {count: 0, points: 0};
  }

  const selectedIssues = [...selected.values()];
  const close = () => setDialog(undefined);
  const activeSprintIds = new Set(current.items.map(({id}) => id));
  const insightChoices = {
    items: [...current.items, ...sprints.items.filter(({id}) => !activeSprintIds.has(id))],
    more: current.hasMore ? current.more : sprints.hasMore ? sprints.more : undefined,
    busy: current.busy || sprints.busy,
    error: current.error ?? sprints.error,
  };
  if (!scrum && !backlogColumn) {
    return (
      <div className="backlog-empty backlog-disabled">
        <Icon name="archive" />
        <p>{t('boards.backlog.kanbanDisabled')}</p>
      </div>
    );
  }
  return (
    <section ref={backlog} tabIndex={-1} className="backlog" aria-label={t('boards.backlog.title')} onFocus={() => {
      const id = focusedRow();
      if (id) setCursor(id);
    }}>
      {presentation}
      {scrum && project.actions.includes('report.view') &&
        <SprintInsights boardId={board.id} choices={insightChoices} revision={revision} />}
      <div className="backlog-toolbar bulk-backlog-toolbar">
        <BacklogDraftAction key={project.id} project={project} refresh={refresh}/>
          {selected.size > 0 && (
            <div className="backlog-selection">
              <strong role="status">{t('boards.backlog.selected', {count: number(selected.size)})}</strong>
              {allAllow('board.rank', selectedIssues) && <button type="button" className="btn" disabled={busy} onClick={() => openMove(selectedIssues)}>
                {t('boards.backlog.move')}
              </button>}
              {allAllow('issue.edit', selectedIssues) && <button className="btn" type="button" disabled={busy} onClick={() => openEpic(selectedIssues)}>
                {t('boards.backlog.assignEpic')}
              </button>}
              {canEditVersions && selectedIssues.length <= placementLimit && selectedIssues.every(cardScope.version) && <button className="btn" type="button" disabled={busy} onClick={() => openVersion(selectedIssues)}>
                {t('boards.versions.assign')}
              </button>}
              <button type="button" className="icon-btn" disabled={busy} aria-label={t('boards.backlog.clearSelection')}
                onClick={clearSelection}><Icon name="close" /></button>
              {selected.size === maxSelection && <p>{canBulk
                ? t('bulk.selectLimit',{count:number(maxSelection)}) : t('boards.backlog.selectionLimit')}</p>}
            </div>
          )}
          <BulkEntry enabled={canBulk} ids={selectedIssues.filter(cardScope.bulk).map(({id}) => id)} showCount={false}
            complete={() => {clearSelection(); refresh();}} />
          {canSprint && (
            <button className="btn primary backlog-create-sprint" disabled={busy} type="button"
              onClick={() => {clearTransient(); setDialog({kind: 'edit'});}}>
              <Icon name="plus" />{t('boards.backlog.newSprint')}
            </button>
          )}
      </div>
      <Notice error={error ?? move.error ?? filteredOverview.error} />
      <RankMoveStatus rejected={rankRejected} />
      <span role="status" className="sr-only">{announcement && t(announcement)}</span>
      <div className="backlog-grid">
        <BacklogFilters count={Number(!!epicFilter) + Number(!!versionFilter)}>
          {releases && !!project.id && <BacklogVersions projectId={project.id} versions={versions} filter={versionFilter} onFilter={setVersionFilter}
            onCreate={canManageVersions && !busy ? () => {clearTransient(); setDialog({kind: 'createVersion'});} : undefined}
            onDrop={drag && drag.issues.every(cardScope.version) && !busy ? (versionId) => {
              setDrag(undefined);
              void assignVersion(drag.issues, versionId);
            } : undefined} />}
          <BacklogEpics epics={epics} filter={epicFilter} onFilter={setFilter}
            onDrop={drag && allAllow('issue.edit', drag.issues) && !busy ? (epic) => {
              setDrag(undefined);
              void assignEpic(drag.issues, epic);
            } : undefined} />
        </BacklogFilters>
        <div className="backlog-groups" role="group" aria-label={t('boards.backlog.sections')}>
          <Notice error={sprints.error ?? current.error} />
          {scrum && (active || sprints.items.length > 0
            ? [...current.items, ...sprints.items].map((sprint, index) => (
              <BacklogGroup key={sprint.id} {...group} title={sprint.name} sprint={sprint}
                section={{id: sprint.id, kind: 'sprint'}} total={totalFor(sprint.id)} initiallyOpen={index < 3}
                sprintActions={canSprint ? {
                  edit: () => {clearTransient(); setDialog({kind: 'edit', sprint});},
                  start: () => {clearTransient(); setDialog({kind: 'start', sprint});},
                  complete: () => {clearTransient(); setDialog({kind: 'complete', sprint});},
                  remove: sprint.status === 'planned' ? () => {clearTransient(); setDialog({kind: 'delete', sprint});} : undefined,
                  active: hasActive && !board.parallelSprints,
                } : undefined} />
            ))
            : ((!sprints.loaded && sprints.busy) || (!current.loaded && current.busy)) && <Loading />)}
          {current.hasMore && <div className="backlog-more"><More busy={current.busy} more={current.more} /></div>}
          {sprints.hasMore && <div className="backlog-more"><More busy={sprints.busy} more={sprints.more} /></div>}
          <BacklogGroup {...group} title={scrum ? unassigned.name : backlogColumn!.name}
            total={totalFor(null)} section={scrum ? noSprint : {id: backlogColumn!.id, kind: 'column'}} />
        </div>
      </div>
      {scrum && canSprint && <details className="panel backlog-completed" open={showCompleted}
        onToggle={(event) => setShowCompleted(event.currentTarget.open)}>
        <summary>{t('boards.composition.completedSprints')}</summary>
        {showCompleted && <>
          <Notice error={completed.error} />
          {!completed.loaded && !completed.error && <Loading />}
          {completed.loaded && !completed.items.length && <p className="muted">{t('boards.composition.completedEmpty')}</p>}
          <ul className="board-administrator-list">
            {completed.items.map(sprint => <li key={sprint.id}>
              <strong>{sprint.name}</strong>
              <button className="text-btn danger" type="button" disabled={busy}
                aria-label={t('boards.composition.deleteSprintName', {name:sprint.name})}
                onClick={() => {clearTransient(); setDialog({kind:'delete', sprint});}}>{t('boards.composition.deleteSprint')}</button>
            </li>)}
          </ul>
          {completed.hasMore && <More busy={completed.busy} more={completed.more} />}
        </>}
      </details>}
      {canSprint && dialog?.kind === 'edit' && <SprintEditor boardId={board.id} sprint={dialog.sprint} close={close} refresh={refresh} />}
      {canSprint && dialog?.kind === 'start' && <SprintActivation boardId={board.id} sprint={dialog.sprint} close={close} refresh={refresh} />}
      {canSprint && dialog?.kind === 'complete' && <SprintCompletion boardId={board.id} sprint={dialog.sprint} planned={sprints.items} close={close} refresh={refresh} />}
      {canSprint && dialog?.kind === 'delete' && <SprintDeletion boardId={board.id} sprint={dialog.sprint} close={close}
        deleted={() => {setAnnouncement('boards.composition.sprintDeleting'); refresh();}} />}
      {canRank && dialog?.kind === 'move' && <BacklogMoveDialog board={board} revision={revision}
        destinations={destinations} ids={dialog.issues.map(({id}) => id)} close={close}
        onMove={(target, anchors) => {close(); rankIssues(dialog.issues, target, anchors, dialog.version, dialog.focusId);}} />}
      {canEditIssues && dialog?.kind === 'epic' && <BacklogEpicDialog epics={epics} close={close}
        onAssign={(epic) => {close(); void assignEpic(dialog.issues, epic);}} />}
      {canEditVersions && dialog?.kind === 'version' && <BacklogVersionDialog projectId={project.id} close={close}
        onAssign={(versionId) => {close(); void assignVersion(dialog.issues, versionId);}} />}
      {canManageVersions && dialog?.kind === 'createVersion' && <BoardVersionEditor projectId={project.id}
        close={close} saved={refresh} />}
      {move.dialog}
      {panelKey && <AgileIssuePanel issueKey={panelKey} panel={panel} close={closePanel} changed={refresh} />}
    </section>
  );
}


function BacklogFilters({count,children}:{count:number;children:ReactNode}) {
  const [open,setOpen] = useState(false);
  const id = useId();
  const {t,number} = useText();
  return <>
    <button className="btn backlog-filters-toggle" type="button" onClick={() => setOpen(value => !value)}
      aria-label={t('boards.backlog.filters')} aria-expanded={open} aria-controls={id}
      aria-describedby={count ? id + '-active' : undefined}>
      <Icon name="filter" />{t('boards.backlog.filters')}
      {count > 0 && <span id={id + '-active'} className="backlog-filters-count">
        {t('boards.backlog.activeFilters', {count:number(count)})}
      </span>}
      <Icon name="chevron" />
    </button>
    <div className="backlog-sidebar" id={id} data-mobile-open={open}>{children}</div>
  </>;
}
