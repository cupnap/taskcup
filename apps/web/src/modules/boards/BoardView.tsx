import {BoardRow, ColumnHeading} from './board-headings';
import {BusinessBoardControls, ColumnPicker} from './board-view-controls';
export {BoardRow, ColumnHeading} from './board-headings';
import {projectFeatureEnabled} from '../projects/project-configuration';
import { useEffect, useRef, useState, type CSSProperties, type DragEvent, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import type { Board, BoardColumn, BoardIssue, BoardMove, BoardOverview, BoardQuickFilter, Sprint, VersionTransfer, WorklogSettings } from '@taskcup/shared';
import { boardGroupBySchema } from '@taskcup/shared';
import { page } from '../../client';
import {useDemoMode} from '../demo/Demo';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Avatar, Field, Input, Loading, Notice } from '../../ui/components';
import { Icon } from '../../ui/icon';
import { EpicSwatch, FlagIndicator } from '../issue-extras/values';
import { issuePage, projectPath, useDelayed, useIssueMembers } from '../issues/api';
import { IssueDialog } from '../issues/common';
import { codeOf } from '../../ui/hooks';
import { useKeyboardCommand } from '../keyboard/commands';
import { VersionTransferProgress } from '../releases/TransferProgress';
import { InlineIssueCreate } from '../views/InlineCreate';
import { boardPath, queryPath, createBoardIssue, type BoardCardsSearch, type BoardProject, useBoardEpics, useBoardLanes, useBoardOverview } from './api';
import { AgileIssuePanel, RankMoveStatus, useBoardCardKeyboard, usePresentationMode } from './board-keyboard';
import { useBoardMove } from './BoardMove';
import { MovePosition, useMovePositions } from './MovePosition';
import { BoardVersionEditor } from './BacklogVersions';
import { BoardSettings } from './BoardSettings';
import { SprintRemaining } from './sprint-remaining';
import { WallboardButton } from './wallboard';
import { BoardColumnAge } from './board-column-age';
import { SprintInsights } from './sprint-insights';
import {useBoardCardScope} from './board-access';
import { useBoardColumns } from './board-columns';
import { adjacentCardRange, applyBoardMove, boardLaneRows, compareBoardRank } from './board-order';
import { BusinessStatusDialog } from './BusinessStatusDialog';
import { useBoardEstimate } from './board-estimation';
import { BoardCardCover, BoardCardFields, BoardIssuePanel } from './card-presentation';
import {useWorklogSettings, useWorklogDuration} from '../worklog/presentation';
import {BulkEntry, bulkSelectionLimit} from '../bulk/Selection';
import './board-view.css';
import './board-search.css';
import './board-lane.css';

export type BoardViewProps = {
  board: Board;
  overview?: BoardOverview;
  project: BoardProject;
  canBulk: boolean;
  revision: number;
  overviewRevision: number;
  refresh: () => void;
  refreshOverview: () => void;
  activeSprint?: Sprint;
  sprintPicker?: boolean;
  backlogHref?: string;
  deleted?: () => void;
  saved?: (board: Board) => void;
};

type MoveTarget = Pick<BoardMove, 'beforeId' | 'afterId'> & {columnId: string};
type Overlay = {move: BoardMove; source: BoardIssue[]; overview?: BoardOverview; committed?: BoardIssue[]};
type MoveSelection = {issueIds: string[]; version: number; activeSprintId?: string};
type MoveMenu = {selection: MoveSelection; focusId: string};
type MoveFocus = {id: string; control?: HTMLElement};
type DragSelection = {move: MoveSelection; lanes: Set<string | null>};
type DropTarget = {
  target: MoveTarget;
  lane: string | null;
  cardId?: string;
  side?: 'before' | 'after';
};
const dragType = 'application/x-taskcup-board-issue';
const rankSelectionLimit = 100;

export function BoardView(props: BoardViewProps) {
  const {board, project, activeSprint, refresh, deleted, saved} = props;
  const [settings, setSettings] = useState(false);
  const demo = useDemoMode();
  const canManage = !demo && !project.archived && (board.canManage ?? project.actions.includes('board.manage'));
  return <>
    <BoardContent key={activeSprint?.id} {...props} openSettings={canManage ? () => setSettings(true) : undefined} />
    {settings && canManage &&
      <BoardSettings board={board} close={() => setSettings(false)} refresh={refresh} deleted={deleted} saved={saved} />}
  </>;
}

function BoardContent({board, overview, project, canBulk, revision, overviewRevision, refresh, refreshOverview, activeSprint, sprintPicker, backlogHref, saved, openSettings}: BoardViewProps & {
  openSettings?: () => void;
}) {
  const {t, number} = useText();
  const {user} = useSession();
  const wallboardRef = useRef<HTMLElement>(null);
  const {data: worklogSettings} = useWorklogSettings();
  const [statusDialog, setStatusDialog] = useState(false);
  const [detail, setDetail] = useState<BoardIssue>();
  const detailOpener = useRef<HTMLButtonElement>(null);
  const estimate = useBoardEstimate(board.presentation?.estimation);
  const configuredEstimate = !!board.presentation?.estimation && board.presentation.estimation.mode !== 'storyPoints';
  const detailEnabled = !!board.presentation?.detail || board.kind === 'business';
  const [releaseOpen, setReleaseOpen] = useState(false);
  const [release, setRelease] = useState<{job: VersionTransfer; name: string; completed?: boolean}>();
  const [filters, setFilters] = useState<BoardCardsSearch>({});
  const [search, setSearch] = useSearchParams();
  const requested = new Set(search.getAll('quickFilterId'));
  const quickFilterId = board.quickFilters.map(({id}) => id).filter((id) => requested.has(id)).sort();
  const [label, setLabel] = useState('');
  const [text, setText] = useState('');
  const debouncedLabel = useDelayed(label.trim());
  const delayedText = useDelayed(text.trim());
  const sprintId = activeSprint?.id ?? overview?.activeSprintId;
  const businessGroups = boardGroupBySchema.options.filter(value => value !== 'category' || board.businessCategoryGrouping);
  const grouping = search.get('groupBy');
  const groupBy = board.kind === 'business' ? businessGroups.find(value => value === grouping) : undefined;
  const laneMode = groupBy ?? board.swimlanes;
  const boardName = t(board.kind === 'scrum' ? 'boards.viewScrum' : board.kind === 'business' ? 'boards.viewBusiness' : 'boards.viewKanban');
  const query = {...filters, groupBy, sprintId: sprintId ?? undefined, quickFilterId, label: label.trim() ? debouncedLabel : '', text: text.trim() ? delayedText : ''};
  const filtered = !!(query.mine || query.recent || query.assigneeId || query.epicId || query.label || query.text || quickFilterId.length);
  const filteredOverview = useBoardOverview(filtered ? board.id : null, query, revision + overviewRevision);
  const totals = filtered ? filteredOverview.data : overview;
  const [selected, setSelected] = useState<string[]>([]);
  const selectionAnchor = useRef<string>(undefined);
  const [menu, setMenu] = useState<MoveMenu>();
  const grid = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<MoveFocus>(undefined);
  const [moveFocus, setMoveFocus] = useState<MoveFocus>();
  const [moved, setMoved] = useState(false);
  const [selectedColumn, setSelectedColumn] = useState<string>();
  const [dragging, setDragging] = useState<string[]>();
  const [target, setTarget] = useState<DropTarget>();
  const drag = useRef<DragSelection | null>(null);
  const [overlay, setOverlay] = useState<Overlay>();
  const columns = board.columns.filter(({backlog}) => !backlog);
  const mobileColumn = columns.find(({id}) => id === selectedColumn) ?? columns[0];
  const estimation = projectFeatureEnabled(project,'estimation');
  const releaseColumn = board.kind === 'kanban' && projectFeatureEnabled(project,'releases') && project.actions.includes('releases.manage') ? columns.at(-1) : undefined;
  const releaseCount = overview?.columns.find(({columnId}) => columnId === releaseColumn?.id)?.count;
  const inactive = board.kind === 'scrum' && sprintId === null;
  const lanes = useBoardLanes(laneMode === 'none' || inactive || board.kind === 'scrum' && !sprintId ? null : board.id,
    query, revision + overviewRevision);
  const laneHeaders = laneMode === 'none' ? [{id: null, name: null}] : lanes.items;
  const cards = useBoardColumns(
    board, project.id, columns.map(({id}) => id), query, revision,
    board.kind === 'scrum' ? sprintId ?? null : board.id, laneHeaders.map(({id}) => id),
  );
  const cardScope = useBoardCardScope(board, project, revision);
  useEffect(() => cardScope.watch(cards.items), [cardScope.watch, cards.items]);
  const canRank = cardScope.any('board.rank');
  const selectable = (issue: BoardIssue) => (canBulk && cardScope.bulk(issue)) || cardScope.allows('board.rank', issue);
  const maximumSelection = canBulk ? bulkSelectionLimit : rankSelectionLimit;
  const canCreate = !!project.id && project.id === board.projectId && !project.archived &&
    project.actions.includes('issue.create') && (board.kind !== 'scrum' || !!sprintId && project.actions.includes('board.rank'));
  const composed = !!board.filterId || quickFilterId.length > 0 || laneMode !== 'none' || configuredEstimate ||
    !!board.presentation?.kanbanSubFilter ||
    !!board.presentation?.colors && board.presentation.colors.mode !== 'none';
  const movement = useBoardMove(board, {
    refresh,
    afterMove: refreshOverview,
    optimistic: (move) => {
      if (!composed) setOverlay({move, source: cards.items, overview: totals});
    },
    commit: async (items, move) => {
      if (!composed) setOverlay({move, source: cards.items, overview: totals, committed: items});
      const focus = pendingFocus.current;
      setSelected((current) => current.filter((id) => !move.issueIds.includes(id)));
      selectionAnchor.current = undefined;
      await Promise.all(move.issueIds.map(cards.update));
      setOverlay((current) => current?.move === move ? undefined : current);
      pendingFocus.current = undefined;
      if (focus) setMoveFocus(focus);
      else setMoved(true);
    },
    rollback: () => {
      pendingFocus.current = undefined;
      setOverlay(undefined);
    },
  });
  const activeOverlay = composed ? undefined : overlay;
  const displayed = activeOverlay ? applyBoardMove(cards.items, activeOverlay.move, activeOverlay.committed) : cards.items;
  const columnIds = new Set(columns.map(({id}) => id));
  const shown = displayed.filter(({columnId}) => columnId && columnIds.has(columnId));
  const groups = laneMode === 'none' ? [{id: null, name: null, items: shown}] : boardLaneRows(lanes.items, shown);
  const selectedDetail = detail && (shown.find(issue => issue.id === detail.id) ?? detail);
  const requestedSelection = new Set(selected);
  const chosen = shown.filter(issue => requestedSelection.has(issue.id) && selectable(issue));
  const selectedIds = chosen.map(({id}) => id);
  const canRankSelection = selectedIds.length <= rankSelectionLimit && chosen.every(issue => cardScope.allows('board.rank',issue));
  const selectedSet = new Set(selectedIds);
  const busy = movement.pending;
  useEffect(() => {
    if (!moveFocus || busy) return;
    const frame = requestAnimationFrame(() => {
      if (moveFocus.control) {
        // Only restore keyboard focus if the refresh detached the active control.
        if (document.activeElement === document.body) {
          const link = grid.current?.querySelector<HTMLElement>('[data-board-card="' + CSS.escape(moveFocus.id) + '"] [data-board-card-link]');
          (moveFocus.control.isConnected ? moveFocus.control : link)?.focus();
        }
      } else if (document.activeElement === document.body || grid.current?.contains(document.activeElement)) {
        const handle = grid.current?.querySelector<HTMLElement>('[data-board-move="' + CSS.escape(moveFocus.id) + '"]:not(:disabled)');
        (handle ?? grid.current)?.focus();
      }
      setMoveFocus(undefined);
      setMoved(true);
    });
    return () => cancelAnimationFrame(frame);
  }, [busy, moveFocus]);
  const counts = countsForBoard(board.columns, totals, activeOverlay, displayed);
  const points = [...counts.values()].reduce((sum, entry) => sum + estimate.total(entry), 0);
  const totalText = configuredEstimate ? estimate.label + ' · ' + estimate.format(points)
    : t('boards.viewPointsTotal', {points: number(points)});

  function changeGroup(value: typeof businessGroups[number]) {
    changeFilters(filters);
    setSearch(previous => {
      const next = new URLSearchParams(previous);
      next.set('groupBy', value);
      return next;
    }, {replace: true});
  }

  function closeDetail() {
    setDetail(undefined);
    detailOpener.current?.focus();
  }

  function clearSelection() {
    selectionAnchor.current = undefined;
    setSelected([]);
  }

  function focusedColumn() {
    return document.activeElement?.closest<HTMLElement>('[data-board-column]')?.dataset.boardColumn;
  }

  function focusColumn(offset: -1 | 1) {
    const current = columns.findIndex(({id}) => id === focusedColumn());
    const next = columns[current < 0 ? (offset > 0 ? 0 : columns.length - 1) : current + offset];
    if (next)
      grid.current?.querySelector<HTMLElement>('[data-board-heading][data-board-column="' + CSS.escape(next.id) + '"]')?.focus();
  }

  const [keyError, setKeyError] = useState<string>();
  const [rankRejected, setRankRejected] = useState(false);
  const rankingFromKeyboard = useRef(false);
  function rankGroup(issue: BoardIssue) {
    return selected.includes(issue.id) ? shown.filter(item => selected.includes(item.id)).sort(compareBoardRank) : [issue];
  }
  async function send(issue: BoardIssue, edge: 'top' | 'bottom') {
    const columnId = issue.columnId;
    if (!columnId) return;
    if (rankingFromKeyboard.current || movement.isPending()) {
      setRankRejected(true);
      return;
    }
    setRankRejected(false);
    const group = rankGroup(issue);
    if (!group.length || (selected.includes(issue.id) && group.length !== selected.length) ||
        group.some(item => item.columnId !== columnId || !cardScope.allows('board.rank', item))) {
      setKeyError('BOARD_RANK_SELECTION_SCOPE');
      return;
    }
    const ids = new Set(group.map(({id}) => id));
    setKeyError(undefined);
    rankingFromKeyboard.current = true;
    try {
      let anchors: Pick<BoardMove, 'beforeId'> = {};
      if (edge === 'top') {
        const path = queryPath(boardPath(board.id) + '/cards',
          {view: 'board', columnId, sprintId: board.kind === 'scrum' ? sprintId ?? undefined : undefined});
        let cursor: string | undefined;
        do {
          const result = await page<BoardIssue>(path, cursor);
          const first = result.items.find(item => !ids.has(item.id));
          if (first) {
            anchors = {beforeId: first.id};
            break;
          }
          cursor = result.nextCursor ?? undefined;
        } while (cursor);
        if (!anchors.beforeId) return;
      }
      if (movement.isPending()) {
        setRankRejected(true);
        return;
      }
      const control = document.activeElement;
      pendingFocus.current = control instanceof HTMLElement && grid.current?.contains(control) ? {id:issue.id, control} : undefined;
      setMoved(false);
      await movement.run({
        columnId, ...anchors, ...selection([...ids]),
        rankWithin: {statusIds: group.map(({statusId}) => statusId)},
      });
    } catch (cause) {
      setKeyError(codeOf(cause));
    } finally {
      rankingFromKeyboard.current = false;
    }
  }
  const keyboard = useBoardCardKeyboard({
    grid, shown, available: !inactive, cardScope, archived: !!project.archived,
    canMove: issue => canRank && !inactive && cardScope.allows('board.rank', issue), send,
  });
  useEffect(() => {
    if (keyboard.panelKey) setDetail(undefined);
  }, [keyboard.panelKey]);
  const presentation = usePresentationMode();
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const laneKey = (id: string | null) => id ?? '';
  useKeyboardCommand(laneMode !== 'none' && !inactive ? {
    id: 'board-swimlanes', label: t('keyboard.catalog.swimlanes'), keys: '-', group: 'navigation', hideInPalette: true,
    run: () => {
      const lanes = groups.map(({id}) => laneKey(id));
      setCollapsed(current => lanes.every(lane => current.has(lane)) ? new Set() : new Set(lanes));
    },
  } : undefined);
  function toggleLane(id: string | null) {
    setCollapsed(current => {
      const next = new Set(current);
      if (!next.delete(laneKey(id))) next.add(laneKey(id));
      return next;
    });
  }

  const canNavigateColumns = !inactive && columns.length > 1;
  useKeyboardCommand(canNavigateColumns ? {
    id: 'next-board-column', label: t('boards.nextColumn'), keys: 'n', group: 'navigation', run: () => focusColumn(1),
  } : undefined);
  useKeyboardCommand(canNavigateColumns ? {
    id: 'previous-board-column', label: t('boards.previousColumn'), keys: 'p', group: 'navigation', run: () => focusColumn(-1),
  } : undefined);

  function changeFilters(next: BoardCardsSearch) {
    setOverlay(undefined);
    clearSelection();
    movement.clearError();
    setFilters(next);
  }

  function changeQuickFilters(ids: string[]) {
    setOverlay(undefined);
    clearSelection();
    movement.clearError();
    const next = new URLSearchParams(search);
    next.delete('quickFilterId');
    for (const id of ids) next.append('quickFilterId', id);
    setSearch(next);
  }

  function toggle(issue: BoardIssue, items: BoardIssue[], extend: boolean) {
    const range = extend ? adjacentCardRange(items, selectionAnchor.current, issue.id) : undefined;
    if (!range) selectionAnchor.current = issue.id;
    setSelected((current) => {
      if (!range && current.includes(issue.id)) return current.filter((value) => value !== issue.id);
      const available = (range ?? [issue]).filter(selectable).map(({id}) => id);
      return [...new Set([...selectedIds, ...available])].slice(0, maximumSelection);
    });
  }

  function selection(issueIds: string[]): MoveSelection {
    return {issueIds, version: board.version, ...(board.kind === 'scrum' && sprintId ? {activeSprintId: sprintId} : {})};
  }

  function beginDrag(event: DragEvent, id: string) {
    const ids = selectedSet.has(id) && canRankSelection ? selectedIds : [id];
    if (!canRank || busy || inactive || !ids.length) {
      event.preventDefault();
      return;
    }
    const lanes = new Set(groups.filter((group) => group.items.some((issue) => ids.includes(issue.id))).map(({id}) => id));
    pendingFocus.current = undefined;
    setMoved(false);
    drag.current = {move: selection(ids), lanes};
    event.dataTransfer.setData(dragType, id);
    event.dataTransfer.effectAllowed = 'move';
    setDragging(ids);
  }

  function clearDrag() {
    drag.current = null;
    setDragging(undefined);
    setTarget(undefined);
  }

  function dragOver(event: DragEvent, next: DropTarget) {
    if (!drag.current || busy || !event.dataTransfer.types.includes(dragType)) return;
    if (!drag.current.lanes.has(next.lane)) {
      setTarget(undefined);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'move';
    setTarget((current) => current?.target.columnId === next.target.columnId && current.lane === next.lane &&
      current.cardId === next.cardId && current.side === next.side ? current : next);
  }

  function drop(event: DragEvent, next: MoveTarget, lane: string | null) {
    if (!drag.current?.lanes.has(lane) || busy || !event.dataTransfer.types.includes(dragType)) return;
    event.preventDefault();
    event.stopPropagation();
    const picked = drag.current.move;
    clearDrag();
    void movement.run({...next, ...picked});
  }

  function cardTarget(event: DragEvent<HTMLElement>, columnId: string, issue: BoardIssue, lane: string | null) {
    const rect = event.currentTarget.getBoundingClientRect();
    const top = event.clientY < rect.top + rect.height / 2;
    return {target: {columnId, ...(top ? {beforeId: issue.id} : {afterId: issue.id})},
      cardId: issue.id, side: top ? 'before' : 'after', lane} satisfies DropTarget;
  }

  function endTarget(columnId: string, items: BoardIssue[]) {
    const last = items.filter(({id}) => !drag.current?.move.issueIds.includes(id)).at(-1);
    return {columnId, afterId: last?.id};
  }

  return (
    <section ref={wallboardRef} className="board-view" aria-label={boardName}>
      <div className="board-view-context">
        <div className="board-view-context-main">
          {board.kind === 'scrum' && projectFeatureEnabled(project,'sprints') && !sprintPicker && (
            <div className="board-sprint-meta">
              <span className={'board-sprint-indicator' + (inactive ? ' inactive' : '')} aria-hidden="true" />
              <span>{t(inactive ? 'boards.viewNoActiveSprint' : sprintId ? 'boards.viewActiveSprint' : 'boards.viewScrum')}</span>
              {activeSprint && !inactive && <strong>{activeSprint.name}</strong>}
            </div>
          )}
          <SprintRemaining sprint={activeSprint} timeZone={user?.timeZone ?? 'UTC'} calendar={board.presentation?.calendar} />
          {board.kind !== 'scrum' && <span className="board-view-kind">{boardName}</span>}
          {estimation && totals && !inactive && <span className="board-view-points">{totalText}</span>}
        </div>
        <WallboardButton target={wallboardRef} />
        {openSettings && (
          <button type="button" className="btn board-view-settings" onClick={openSettings}>
            <Icon name="settings" />{t('boards.settings')}
          </button>
        )}
      </div>
      {board.kind === 'scrum' && project.actions.includes('report.view') &&
        <SprintInsights boardId={board.id} sprint={activeSprint} revision={revision + overviewRevision} />}
      <Notice error={movement.error ?? keyError ?? lanes.error} />
      <RankMoveStatus rejected={rankRejected} />
      <span role="status" className="sr-only">{moved && !busy && t('boards.moveComplete')}</span>
      {presentation}
      {release && (release.completed
        ? <p role="status" className="notice success board-released">
            {t('boards.versions.shipped')}{' '}
            <Link to={projectPath(project.id) + '/releases/' + release.job.id}>{release.name}</Link>
          </p>
        : <VersionTransferProgress key={release.job.transferId} projectId={project.id} transferId={release.job.transferId}
            name={release.name} focus canRetry={!!releaseColumn} completed={() => {
              setRelease({...release, completed: true});
              refresh();
            }} />)}
      {inactive ? (
        <div className="board-view-inactive">
          <Icon name="layers" />
          <p dir="auto">{t('boards.viewNoActiveHelp')}</p>
          {backlogHref && <Link className="btn" to={backlogHref}>{t('boards.viewOpenBacklog')}</Link>}
        </div>
      ) : (
        <>
          <BoardFilters boardId={board.id} projectId={project.id} revision={revision} filters={filters} label={label}
            quickFilters={board.quickFilters} selected={quickFilterId} changeQuickFilters={changeQuickFilters}
            change={changeFilters} setLabel={(value) => {setLabel(value); clearSelection(); setOverlay(undefined);}}
            text={text} setText={(value) => {setText(value); clearSelection(); setOverlay(undefined);}} />
          {board.kind === 'business' && <BusinessBoardControls laneMode={laneMode} changeGroup={changeGroup}
            groups={businessGroups} canCreateStatus={board.canCreateStatus} addStatus={() => setStatusDialog(true)}/>}
          <Notice error={filteredOverview.error} />
          <div className="board-selection bulk-board-selection">
            {selectedIds.length > 0 && <>
              <p role="status">{t('boards.viewSelected', {count: number(selectedIds.length)})}</p>
              {canRank && canRankSelection && <button className="btn primary" type="button" disabled={busy} onClick={() => {
                const focusId = selectedIds[0];
                if (focusId) setMenu({selection: selection(selectedIds), focusId});
              }}>
                <Icon name="arrow" />{t('boards.viewMove')}
              </button>}
              <button className="text-btn" type="button" onClick={clearSelection}>
                {t('boards.viewClearSelection')}
              </button>
            </>}
            <BulkEntry enabled={canBulk} ids={chosen.filter(cardScope.bulk).map(({id}) => id)} showCount={false}
              complete={() => {clearSelection(); refresh(); refreshOverview();}} />
          </div>
          {!columns.length && <p className="notice">{t('boards.viewNoColumns')}</p>}
          {board.kind === 'scrum' && sprintId === undefined && <Loading />}
          {mobileColumn && <ColumnPicker column={mobileColumn.id} columns={columns} counts={counts} select={setSelectedColumn}/>}
          {laneMode !== 'none' && (lanes.busy && !lanes.loaded ? <Loading /> :
            lanes.loaded && groups.length === 0 && <p className="muted">{t('boards.noMatchingCards')}</p>)}
          {columns.length > 0 && (
            <div className="board-detail-layout">
            <div className="board-scroll" ref={grid} tabIndex={0} role="region" aria-label={t('boards.viewBoardGrid')}
              onFocus={(event) => {
                const id = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-board-card]')?.dataset.boardCard : undefined;
                if (id) keyboard.select(id);
              }}
              onDragLeave={(event) => {
                const next = event.relatedTarget;
                if (!(next instanceof Node) || !event.currentTarget.contains(next)) setTarget(undefined);
              }}>
              <div className="board-grid" style={{'--board-column-count': columns.length} as CSSProperties}>
                {columns.map((column) => <ColumnHeading key={column.id} column={column} count={counts.get(column.id)}
                  mobileVisible={column.id === mobileColumn?.id}
                  tone={columnTone(board, column)} metric={estimation && configuredEstimate && estimate.label + ' · ' +
                    estimate.format(estimate.total(counts.get(column.id) ?? {points: 0})) || undefined}
                  action={column.id === releaseColumn?.id && (
                    <button type="button" className="btn board-release-button"
                      disabled={busy || releaseCount === 0 || !!release && !release.completed}
                      title={releaseCount === 0 ? t('boards.error.KANBAN_NO_RELEASE_ISSUES') : undefined}
                      onClick={() => setReleaseOpen(true)}>{t('boards.versions.release')}</button>
                  )} />)}
                {groups.map((group) => {
                  const laneColumns = issuesByColumn(group.items);
                  const mobileCount = laneColumns.get(mobileColumn?.id ?? '')?.length ?? 0;
                  const mobileLane = mobileCount > 0 || groups[0] === group;
                  return (
                    <BoardRow key={group.id ?? 'all'} name={group.id
                      ? group.name ?? t(laneMode === 'assignee' ? 'boards.viewUnassigned' : laneMode === 'epic' ? 'boards.viewNoEpic'
                        : laneMode === 'category' ? 'boards.viewNoCategory' : 'boards.otherLane')
                      : undefined} count={group.items.length} mobileCount={mobileCount} collapsed={collapsed.has(laneKey(group.id))} toggle={() => toggleLane(group.id)}>
                      {columns.map((column) => {
                        const items = laneColumns.get(column.id) ?? [];
                        const hot = target?.target.columnId === column.id && target.lane === group.id;
                        const count = counts.get(column.id);
                        const columnPage = cards.column(column.id, group.id);
                        const end = () => columnPage.nextCursor ? {columnId: column.id} : endTarget(column.id, items);
                        return (
                          <div key={column.id} className="board-cell" role="group" aria-label={column.name} data-over={hot || undefined}
                            data-mobile-visible={column.id === mobileColumn?.id && mobileLane}
                            data-wip={count?.overLimit || undefined} data-board-column={column.id}
                            onDragOver={(event) => dragOver(event, {target: end(), lane: group.id})}
                            onDrop={(event) => drop(event, end(), group.id)}>
                            {items.map((issue) => (
                              <BoardCard key={issue.id} issue={issue} keyboardSelected={keyboard.selectedId === issue.id} canRank={cardScope.allows('board.rank', issue)} busy={busy} worklogSettings={worklogSettings}
                                estimation={estimation} selectEnabled={selectable(issue)}
                                metric={estimate} open={detailEnabled ? button => {
                                  if (keyboard.panelKey) keyboard.dismiss();
                                  detailOpener.current = button;
                                  setDetail(issue);
                                } : undefined}
                                selected={selectedSet.has(issue.id)} canSelect={selectedIds.length < maximumSelection || selectedSet.has(issue.id)}
                                moving={!!dragging?.includes(issue.id)}
                                dropSide={hot && target.cardId === issue.id ? target.side : undefined}
                                toggle={extend => toggle(issue, items, extend)} menu={() => setMenu({selection: selection([issue.id]), focusId: issue.id})}
                                dragStart={(event) => beginDrag(event, issue.id)} dragEnd={clearDrag}
                                dragOver={(event) => {
                                  if (drag.current?.move.issueIds.includes(issue.id)) return;
                                  dragOver(event, cardTarget(event, column.id, issue, group.id));
                                }}
                                drop={(event) => {
                                  if (drag.current?.move.issueIds.includes(issue.id)) {
                                    event.preventDefault();
                                    event.stopPropagation();
                                    clearDrag();
                                    return;
                                  }
                                  drop(event, cardTarget(event, column.id, issue, group.id).target, group.id);
                                }} />
                            ))}
                            {canCreate && group === groups[0] && column.statusIds.length > 0 && <InlineIssueCreate
                              key={sprintId ?? column.id} projectId={project.id}
                              submit={fields => createBoardIssue(board.id, {
                                ...fields, version: board.version, columnId: column.id, sprintId: sprintId ?? undefined,
                              })}
                              created={issue => {
                                refreshOverview();
                                if (!('hiddenBySecurity' in issue)) void cards.update(issue.id);
                              }} />}
                            {!items.length && (columnPage.busy ? <Loading /> : (
                              <p className="board-cell-empty">
                                {t(hot ? 'boards.viewDropHere' : columnPage.nextCursor && (count?.count ?? 0) > 0
                                  ? 'boards.viewUnloadedCards' : 'boards.viewNoCards')}
                              </p>
                            ))}
                            {(columnPage.nextCursor || columnPage.error) && (
                                <div className="board-column-pagination" data-column-id={column.id}>
                                  <Notice error={columnPage.error} />
                                  <button className="btn" type="button" disabled={columnPage.busy || busy}
                                    onClick={() => cards.more(column.id, group.id)} aria-label={t('boards.viewMoreInColumn', {column: column.name})}>
                                    {t('workspace.more')}
                                  </button>
                                </div>
                              )}
                          </div>
                        );
                      })}
                    </BoardRow>
                  );
                })}
              </div>
              {lanes.hasMore && <button className="btn board-more-lanes" type="button" disabled={lanes.busy} onClick={lanes.more}>
                {t('boards.moreLanes')}
              </button>}
            </div>
            {selectedDetail && detailEnabled && !keyboard.panelKey && <BoardIssuePanel key={selectedDetail.id} board={board} issue={selectedDetail}
              revision={revision + overviewRevision} close={closeDetail} refresh={() => {void cards.update(selectedDetail.id); refreshOverview();}}
              canEdit={cardScope.allows('issue.edit', selectedDetail)} />}
            </div>
          )}
        </>
      )}
      {statusDialog && board.canCreateStatus && <BusinessStatusDialog board={board} close={() => setStatusDialog(false)} saved={updated => {
        saved?.(updated);
        refresh();
      }} />}
      {releaseColumn && releaseOpen && <BoardVersionEditor projectId={project.id} boardId={board.id}
        close={() => setReleaseOpen(false)} queued={(job, name) => setRelease({job, name})} />}
      {menu && canRank && (
        <MoveDestination board={board} items={shown} ids={menu.selection.issueIds} revision={revision} sprintId={menu.selection.activeSprintId}
          close={() => setMenu(undefined)} submit={(next) => {
            if (busy) return;
            pendingFocus.current = {id:menu.focusId};
            setMoved(false);
            setMenu(undefined);
            void movement.run({...next, ...menu.selection});
          }} />
      )}
      {canRank && movement.dialog}
      {keyboard.panelKey && <AgileIssuePanel issueKey={keyboard.panelKey} panel={keyboard.panel}
        close={keyboard.close} changed={id => void cards.update(id)} />}
    </section>
  );
}

function BoardFilters({boardId, projectId, revision, filters, label, quickFilters, selected, change, setLabel, changeQuickFilters, text, setText}: {
  boardId: string; projectId: string; revision: number; filters: BoardCardsSearch; label: string;
  quickFilters: BoardQuickFilter[]; selected: string[];
  change: (value: BoardCardsSearch) => void; setLabel: (value: string) => void; changeQuickFilters: (ids: string[]) => void;
  text: string; setText: (value: string) => void;
}) {
  const {t} = useText();
  const [open, setOpen] = useState(false);
  const members = useIssueMembers(open || filters.assigneeId ? projectId : undefined, revision);
  const epics = useBoardEpics(open || filters.epicId ? boardId : null, revision);
  const active = filters.mine || filters.recent || filters.assigneeId || filters.epicId || label || text || selected.length > 0;
  return (
    <div className="board-filters">
      <div className="board-filter-bar">
        <label className="board-card-search">
          <i className="issue-magnify" aria-hidden="true" />
          <span className="sr-only">{t('boards.viewSearch')}</span>
          <input type="search" value={text} maxLength={254} placeholder={t('boards.viewSearch')}
            onChange={(event) => setText(event.target.value)} />
        </label>
        <button type="button" className="btn board-filter-toggle" aria-pressed={!!filters.mine}
          onClick={() => change({...filters, mine: !filters.mine, assigneeId: undefined})}>{t('boards.viewMine')}</button>
        <button type="button" className="btn board-filter-toggle" aria-pressed={!!filters.recent}
          onClick={() => change({...filters, recent: !filters.recent})}>{t('boards.viewRecent')}</button>
        <button type="button" className="btn board-filter-toggle" aria-expanded={open}
          onClick={() => setOpen((visible) => !visible)}>
          <Icon name="settings" />{t('boards.viewFilters')}
        </button>
        {quickFilters.map(({id, name}) => {
          const pressed = selected.includes(id);
          return <button key={id} type="button" className="btn board-filter-toggle board-quick-filter" aria-pressed={pressed}
            onClick={() => changeQuickFilters(pressed ? selected.filter((item) => item !== id) : [...selected, id])}>{name}</button>;
        })}
        {active && <button className="text-btn" type="button" onClick={() => {
          change({}); setLabel(''); setText(''); if (selected.length) changeQuickFilters([]);
        }}>
          {t('boards.viewClearFilters')}
        </button>}
      </div>
      {open && (
        <div className="board-filter-panel">
          <div>
            <Field label={t('boards.viewAssignee')}>
              <select value={filters.assigneeId ?? ''} onChange={(event) => change({
                ...filters, mine: undefined, assigneeId: event.target.value || undefined,
              })}>
                <option value="">{t('boards.viewAllAssignees')}</option>
                <option value="unassigned">{t('boards.viewUnassigned')}</option>
                {members.items.map(({userId, name}) => <option key={userId} value={userId}>{name}</option>)}
              </select>
            </Field>
            {members.hasMore && <button className="text-btn" type="button" disabled={members.busy} onClick={members.more}>{t('workspace.more')}</button>}
            <Notice error={members.error} />
          </div>
          <div>
            <Field label={t('boards.viewEpic')}>
              <select value={filters.epicId ?? ''} onChange={(event) => change({...filters, epicId: event.target.value || undefined})}>
                <option value="">{t('boards.viewAllEpics')}</option>
                <option value="none">{t('boards.viewNoEpic')}</option>
                {epics.items.map(({id, key, title, epicName}) => <option key={id} value={id}>{key} {epicName ?? title}</option>)}
              </select>
            </Field>
            {epics.hasMore && <button className="text-btn" type="button" disabled={epics.busy} onClick={epics.more}>{t('workspace.more')}</button>}
            <Notice error={epics.error} />
          </div>
          <Input label={t('boards.viewLabel')} value={label} type="search" maxLength={64}
            onChange={(event) => setLabel(event.target.value)} />
        </div>
      )}
    </div>
  );
}


function issueKind(type: string) {
  if (/^(эпик|epic)$/i.test(type)) return 'bolt';
  if (/^(история|story)$/i.test(type)) return 'bookmark';
  if (/^(баг|bug)$/i.test(type)) return 'bug';
  if (/^(подзадача|subtask)$/i.test(type)) return 'copy';
  return 'checkSquare';
}

function BoardCard({issue, canRank, selectEnabled, busy, selected, canSelect, moving, dropSide, toggle, menu, dragStart, dragEnd, dragOver, drop,
  worklogSettings, metric, open, estimation, keyboardSelected}: {
  issue: BoardIssue; keyboardSelected: boolean; worklogSettings?: WorklogSettings; estimation: boolean; canRank: boolean; selectEnabled: boolean; busy: boolean; selected: boolean; canSelect: boolean; moving: boolean;
  dropSide?: 'before' | 'after'; toggle: (extend: boolean) => void; menu: () => void;
  metric: ReturnType<typeof useBoardEstimate>; open?: (button: HTMLButtonElement) => void;
  dragStart: (event: DragEvent<HTMLElement>) => void; dragEnd: () => void;
  dragOver: (event: DragEvent<HTMLElement>) => void; drop: (event: DragEvent<HTMLElement>) => void;
}) {
  const {t} = useText();
  const duration = useWorklogDuration(worklogSettings);
  const kind = issueKind(issue.typeName);
  const points = metric.read(issue);
  return (
    <article className="board-card" data-board-card={issue.id} data-keyboard-selected={keyboardSelected || undefined} data-issue-flagged={issue.flagged || undefined} draggable={canRank && !busy} aria-label={issue.key}
      data-selected={selected || undefined} data-moving={moving || undefined} data-drop={dropSide} data-color={!!issue.color || undefined}
      style={issue.color ? {'--board-card-color': issue.color} as CSSProperties : undefined}
      onDragStart={dragStart} onDragEnd={dragEnd} onDragOver={dragOver} onDrop={drop}>
      <div className="board-card-top">
        <div className="board-card-ref">
          <span className="board-card-kind" data-kind={kind} title={issue.typeName}><Icon name={kind} /></span>
          <Link dir="ltr" draggable={false} to={issuePage(issue.key)}>{issue.key}</Link>
          {issue.flagged && <FlagIndicator />}
        </div>
        {(selectEnabled || canRank) && (
          <div className="board-card-actions">
            {selectEnabled && <label className="board-card-select"><input type="checkbox" checked={selected} disabled={busy || !canSelect}
              onChange={event => toggle((event.nativeEvent as MouseEvent).shiftKey)}
              aria-label={t('boards.viewSelectCard', {key: issue.key})} /></label>}
            {canRank && <button className="icon-btn" type="button" disabled={busy} aria-label={t('boards.viewMoveCard', {key: issue.key})} data-board-move={issue.id}
              onClick={menu}><Icon name="dots" /></button>}
          </div>
        )}
      </div>
      <BoardCardCover issue={issue} />
      {open ? <button data-board-card-link className="board-card-title board-card-open" type="button" title={issue.title}
        aria-label={t('boards.presentation.openDetail', {key: issue.key, title: issue.title})}
        onClick={event => open(event.currentTarget)}>{issue.title}</button>
        : <Link data-board-card-link className="board-card-title" title={issue.title} to={issuePage(issue.key)} draggable={false}>{issue.title}</Link>}
      {issue.parentKey && (
        <Link className="board-card-parent" to={issuePage(issue.parentKey)} draggable={false}>
          <Icon name="copy" />{t('boards.viewParentCard', {key: issue.parentKey})}
        </Link>
      )}
      {issue.epicId && issue.epicName && <span className="issue-extras-epic-tag" title={issue.epicName}>
        {issue.epicColor && <EpicSwatch value={issue.epicColor} />}{issue.epicName}
      </span>}
      {issue.labels.length > 0 && <ul className="board-card-labels">
        {issue.labels.slice(0, 3).map((label) => <li key={label} title={label}>{label}</li>)}
      </ul>}
      {worklogSettings?.enabled && issue.timeTracking && <dl className="worklog-values board-worklog">
        <div><dt>{t('worklog.remainingEstimate')}</dt><dd>{duration(issue.timeTracking.remainingEstimate)}</dd></div>
        <div><dt>{t('worklog.timeSpent')}</dt><dd>{duration(issue.timeTracking.timeSpent ?? 0)}</dd></div>
      </dl>}
      <BoardCardFields fields={issue.fields} worklogSettings={worklogSettings} />
      <footer className="board-card-bottom">
        <span className="board-card-priority">{issue.priorityName}</span>
        <BoardColumnAge enteredAt={issue.columnEnteredAt} />
        {estimation && points !== null && <span className="board-card-points" title={metric.label}>
          {metric.format(points)}
        </span>}
        {issue.assigneeName && <span title={issue.assigneeName} className="board-card-assignee" role="img" aria-label={issue.assigneeName}>
          <Avatar name={issue.assigneeName} />
        </span>}
      </footer>
    </article>
  );
}

function MoveDestination({board, items, ids, close, submit, revision, sprintId}: {
  board: Board; items: BoardIssue[]; ids: string[]; close: () => void;
  submit: (target: MoveTarget) => void; revision: number; sprintId?: string;
}) {
  const {t} = useText();
  const origin = items.find(({id}) => ids.includes(id))?.columnId;
  const [columnId, setColumnId] = useState(origin ?? board.columns[0]?.id ?? '');
  const [position, setPosition] = useState('bottom');
  const column = board.columns.find(({id}) => id === columnId);
  const choices = useMovePositions(board.id, column?.backlog ? {view: 'backlog'} : {view: 'board', columnId, sprintId},
    revision, ids, position);
  function move(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (column && choices.placement) submit({columnId, ...choices.placement});
  }
  return (
    <IssueDialog title={t('boards.viewMove')} close={close}>
      <form className="board-dialog-content board-move-form" onSubmit={move}>
        <Field label={t('boards.viewChooseColumn')}>
          <select value={columnId} data-initial-focus onChange={(event) => {setColumnId(event.target.value); setPosition('bottom');}}>
            {board.columns.map(({id, name}) => <option key={id} value={id}>{name}</option>)}
          </select>
        </Field>
        <MovePosition value={position} choose={event => setPosition(event.target.value)} choices={choices} />
        <div className="button-row board-dialog-actions">
          <button className="btn" type="button" onClick={close}>{t('issues.cancel')}</button>
          <button className="btn primary" type="submit" disabled={!column || !choices.placement}>{t('boards.viewMove')}</button>
        </div>
      </form>
    </IssueDialog>
  );
}

function issuesByColumn(items: BoardIssue[]) {
  const groups = new Map<string, BoardIssue[]>();
  for (const item of items) {
    if (!item.columnId) continue;
    const group = groups.get(item.columnId);
    if (group) group.push(item);
    else groups.set(item.columnId, [item]);
  }
  return groups;
}

function columnTone(board: Board, column: BoardColumn) {
  const statuses = board.statuses.filter(({id}) => column.statusIds.includes(id));
  const category = statuses[0]?.category;
  return statuses.every((status) => status.category === category) ? category : undefined;
}

function countsForBoard(columns: BoardColumn[], overview: BoardOverview | undefined, overlay: Overlay | undefined, displayed: BoardIssue[]) {
  const counts = new Map(overview?.columns.map((entry) => [entry.columnId, {...entry}]));
  if (!overlay || overlay.overview !== overview) return counts;
  const oldItems = new Map(overlay.source.map((item) => [item.id, item]));
  const currentItems = new Map(displayed.map((item) => [item.id, item]));
  function adjust(item: BoardIssue | undefined, direction: -1 | 1) {
    const count = item?.columnId && counts.get(item.columnId);
    if (!count) return;
    count.count += direction;
    count.wipCount += direction;
    count.points += (item.storyPoints ?? 0) * direction;
  }
  for (const id of overlay.move.issueIds) {
    const before = oldItems.get(id);
    const after = currentItems.get(id);
    if (before?.columnId === after?.columnId && before?.storyPoints === after?.storyPoints) continue;
    adjust(before, -1);
    adjust(after, 1);
  }
  for (const {id, wipLimit} of columns) {
    const count = counts.get(id);
    if (count) count.overLimit = wipLimit !== null && count.wipCount > wipLimit;
  }
  return counts;
}
