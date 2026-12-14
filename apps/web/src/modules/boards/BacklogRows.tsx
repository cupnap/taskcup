import { useEffect, useId, useLayoutEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { Board, BoardIssue, Sprint } from '@taskcup/shared';
import { useText } from '../../i18n';
import { Avatar, Loading, Notice } from '../../ui/components';
import { Icon, type IconName } from '../../ui/icon';
import { EpicSwatch, FlagIndicator } from '../issue-extras/values';
import { issuePage } from '../issues/api';
import { IssueStatusPill, More } from '../issues/common';
import type {BoardCardScope} from './board-access';
import { useBoardCards } from './api';
import {BoardCardFields} from './card-presentation';
import type {useBoardEstimate} from './board-estimation';
import {
  applyBacklogPlacement, applyEpicPlacement, type BacklogAnchors, type BacklogSection,
  type BacklogPlacement, type EpicPlacement,
} from './backlog-operations';

export type KeyboardRows = Map<string, {issue: BoardIssue; send: (edge: 'top' | 'bottom') => void}>;

type GroupDrag = {
  sourceIds: ReadonlySet<string>;
  onDragStart: (issue: BoardIssue) => void;
  clearDrag: () => void;
  onDrop: (target: BacklogSection, anchors: BacklogAnchors) => void;
};

type BacklogGroupProps = {
  board: Board;
  cardScope: BoardCardScope;
  metric: ReturnType<typeof useBoardEstimate>;
  section: BacklogSection;
  title: string;
  sprint?: Sprint;
  total?: {count: number; points: number; estimate?: number};
  revision: number;
  epicFilter?: string;
  versionFilter?: string;
  placement?: BacklogPlacement;
  epicPlacement?: EpicPlacement;
  selected: ReadonlyMap<string, BoardIssue>;
  toggleSelection?: (issue: BoardIssue, items: BoardIssue[], extend: boolean) => void;
  canRank: boolean;
  canBulk: boolean;
  placementLimit:number;
  selectionLimit:number;
  busy: boolean;
  onMove: (issues: BoardIssue[], target: BacklogSection, anchors: BacklogAnchors, focusId?: string, rankOnly?: true) => void;
  keyboardRows: KeyboardRows;
  onStaleRank: () => void;
  moveFocus?: {id: string; target: BacklogSection};
  onMoveDialog: (issues: BoardIssue[], focusId: string) => void;
  onEpicDialog: (issues: BoardIssue[]) => void;
  onVersionDialog?: (issues: BoardIssue[]) => void;
  inlineCreate?: (section: BacklogSection, refresh: () => void) => ReactNode;
  drag: GroupDrag;
  initiallyOpen?: boolean;
  estimation?: boolean;
  sprintActions?: {
    edit: () => void;
    start: () => void;
    complete: () => void;
    remove?: () => void;
    active: boolean;
  };
};

function SprintDates({sprint}: {sprint: Sprint}) {
  const {t, dateOnly} = useText();
  const start = sprint.startDate;
  const end = sprint.endDate;
  if (start && end)
    return <span>{t('boards.backlog.dateRange', {start: dateOnly(start), end: dateOnly(end)})}</span>;
  if (start) return <span>{t('boards.backlog.startsOn', {date: dateOnly(start)})}</span>;
  return end ? <span>{t('boards.backlog.endsOn', {date: dateOnly(end)})}</span> : null;
}

export function BacklogGroup(props: BacklogGroupProps) {
  const {board, metric, title, sprint, total, sprintActions, section, drag, busy, initiallyOpen = true, estimation = true, canRank, moveFocus} = props;
  const {t, number} = useText();
  const mode = board.presentation?.estimation?.mode ?? 'storyPoints';
  const [open, setOpen] = useState(initiallyOpen);
  const [target, setTarget] = useState(false);
  const id = useId();
  const group = useRef<HTMLElement>(null);
  const lastFocused = useRef<typeof moveFocus>(undefined);
  const focus = moveFocus?.target.id === section.id && moveFocus.target.kind === section.kind ? moveFocus : undefined;
  useEffect(() => {
    if (!focus || busy || lastFocused.current === focus) return;
    if (!open) {
      setOpen(true);
      return;
    }
    const frame = requestAnimationFrame(() => {
      const row = group.current?.querySelector('[data-backlog-issue="' + CSS.escape(focus.id) + '"]');
      const control = row?.querySelector<HTMLElement>('summary') ?? row?.querySelector<HTMLElement>('.backlog-issue-link') ??
        group.current?.querySelector<HTMLElement>('.backlog-group-toggle');
      lastFocused.current = focus;
      control?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [busy, focus, open]);
  const canDrop = canRank && !busy && drag.sourceIds.size > 0;
  return (
    <section className="backlog-group" ref={group} aria-labelledby={id} data-drop-target={target && canDrop || undefined}
      onDragOver={canDrop ? (event) => {
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        setTarget(true);
      } : undefined}
      onDragLeave={(event) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setTarget(false);
      }}
      onDrop={canDrop ? (event) => {
        event.preventDefault();
        event.stopPropagation();
        setOpen(true);
        setTarget(false);
        drag.onDrop(section, {});
      } : undefined}
    >
      <header className="backlog-group-heading">
        <div className="backlog-group-main">
          <h2 id={id}>
            <button type="button" className="backlog-group-toggle" aria-expanded={open}
              aria-controls={id + '-items'} onClick={() => setOpen((value) => !value)}>
              <Icon name="chevron" />{title}
            </button>
          </h2>
          {sprint && (
            <div className="backlog-sprint-meta">
              <span className="backlog-sprint-state" data-active={sprint.status === 'active' || undefined}>
                {t(sprint.status === 'active' ? 'boards.backlog.active' : 'boards.backlog.planned')}
              </span>
              <SprintDates sprint={sprint} />
            </div>
          )}
        </div>
        {total && (
          <div className="backlog-totals">
            <span>{t('boards.backlog.count', {count: number(total.count)})}</span>
            {estimation && mode !== 'issueCount' && <span>{mode === 'storyPoints' ? t('boards.backlog.estimate', {points: number(total.points)}) :
              t('boards.backlog.configuredEstimate', {label: metric.label, value: metric.format(metric.total(total))})}</span>}
          </div>
        )}
        {sprint && sprintActions && (
          <div className="backlog-group-actions">
            {sprint.status === 'active'
              ? <button className="btn" type="button" onClick={sprintActions.complete} disabled={busy}>{t('boards.backlog.completeSprint')}</button>
              : <button className="btn" type="button" onClick={sprintActions.start} disabled={busy || sprintActions.active}
                title={sprintActions.active ? t('boards.error.SPRINT_ALREADY_ACTIVE') : undefined}>{t('boards.backlog.startSprint')}</button>}
            <button className="icon-btn" type="button" onClick={sprintActions.edit} disabled={busy}
              aria-label={t('boards.backlog.sprintDetails', {name: sprint.name})}><Icon name="settings" /></button>
            {sprintActions.remove && <button className="btn board-danger" type="button" onClick={sprintActions.remove} disabled={busy}
              aria-label={t('boards.composition.deleteSprintName', {name:sprint.name})}>{t('boards.composition.deleteSprint')}</button>}
          </div>
        )}
      </header>
      {open && sprint?.goal && <p className="backlog-sprint-goal">{sprint.goal}</p>}
      <div id={id + '-items'} hidden={!open}>
        {open && <BacklogRows {...props} />}
      </div>
    </section>
  );
}

function BacklogRows(props: BacklogGroupProps) {
  const {board, cardScope, metric, section, revision, epicFilter, versionFilter, placement, epicPlacement, selected, toggleSelection, busy,
    onMove, onMoveDialog, onEpicDialog, onVersionDialog, drag, canRank, canBulk, placementLimit, selectionLimit, estimation, keyboardRows, onStaleRank} = props;
  const {t} = useText();
  const cards = useBoardCards(board.id, {view: 'backlog',
    sprintId: section.kind === 'sprint' ? section.id ?? undefined : undefined,
    epicId: epicFilter,
    versionId: versionFilter,
  }, revision);
  useEffect(() => cardScope.watch(cards.items), [cardScope.watch, cards.items]);
  const confirmed = useRef<{rank?: BacklogPlacement; epic?: EpicPlacement}>({});
  useEffect(() => {
    if (!cards.stale && cards.loaded)
      confirmed.current = {rank: placement?.committed ? placement : undefined, epic: epicPlacement?.committed ? epicPlacement : undefined};
  }, [cards.stale, cards.loaded, placement, epicPlacement]);
  const rankConfirmed = placement?.committed && (!cards.stale || confirmed.current.rank === placement);
  const epicConfirmed = epicPlacement?.committed && (!cards.stale || confirmed.current.epic === epicPlacement);
  const ranked = applyBacklogPlacement(cards.items, section, rankConfirmed ? undefined : placement);
  const items = applyEpicPlacement(ranked, epicConfirmed ? undefined : epicPlacement, epicFilter);
  const canDrop = canRank && !busy && drag.sourceIds.size > 0;
  const statuses = new Map(board.statuses.map((status) => [status.id, status]));
  useLayoutEffect(() => {
    const rows = new Map(items.map((issue) => [issue.id, {
      issue,
      send(edge: 'top' | 'bottom') {
        const group = selected.has(issue.id) ? items.filter(item => selected.has(item.id)) : [issue];
        if ((selected.has(issue.id) && group.length !== selected.size) || !group.every(item => cardScope.allows('board.rank', item))) {
          onStaleRank();
          return;
        }
        const ids = new Set(group.map(item => item.id));
        const first = items.find(item => !ids.has(item.id));
        if (edge === 'top' && !first) return;
        if (edge === 'bottom' && !cards.hasMore && group.every((item, index) => items[items.length - group.length + index]?.id === item.id))
          return;
        onMove(group, section, edge === 'top' ? {beforeId: first!.id} : {}, issue.id, true);
      },
    }]));
    for (const [id, row] of rows) keyboardRows.set(id, row);
    return () => {
      for (const [id, row] of rows) if (keyboardRows.get(id) === row) keyboardRows.delete(id);
    };
  });
  return (
    <div className="backlog-group-items" aria-busy={cards.busy || undefined}>
      <Notice error={cards.error} />
      {items.length === 0 && (cards.busy ? <Loading /> : !cards.error && <p className="backlog-empty">{t('boards.backlog.empty')}</p>)}
      {items.length > 0 && (
        <ul className="backlog-rows">
          {items.map((issue, index) => {
            const previous = items[index - 1];
            const next = items[index + 1];
            const first = items[0];
            const rank = cardScope.allows('board.rank', issue);
            const edit = cardScope.allows('issue.edit', issue);
            const bulk = canBulk && cardScope.bulk(issue);
            const group = selected.has(issue.id) && selected.size <= placementLimit ? [...selected.values()] : [issue];
            const selectable = toggleSelection && (selected.has(issue.id) || selected.size < selectionLimit) ? toggleSelection : undefined;
            const placement = group.every(item => cardScope.allows('board.rank', item));
            const epic = group.every(item => cardScope.allows('issue.edit', item));
            return (
              <BacklogRow
                key={issue.id} issue={issue} statuses={statuses} metric={metric} estimation={estimation}
                selected={selected.has(issue.id)} toggleSelection={selectable && (rank || edit || bulk)
                  ? extend => selectable(issue, items, extend) : undefined}
                childSelection={canBulk ? {selected,toggleSelection,selectionLimit} : undefined}
                selectedActions={group}
                busy={busy || undefined} canDrag={placement || epic}
                drag={drag} dragging={drag.sourceIds.has(issue.id)}
                drop={canDrop && !drag.sourceIds.has(issue.id) ? (anchors) => drag.onDrop(section, anchors) : undefined}
                moveUp={rank && previous ? () => onMove([issue], section, {beforeId: previous.id}) : undefined}
                moveDown={rank && next ? () => onMove([issue], section, {afterId: next.id}) : undefined}
                moveToTop={rank && first && first.id !== issue.id ? () => onMove([issue], section, {beforeId: first.id}) : undefined}
                moveToBottom={rank && (next || cards.hasMore) ? () => onMove([issue], section, {}) : undefined}
                moveDialog={placement ? onMoveDialog : undefined}
                epicDialog={epic ? onEpicDialog : undefined}
                versionDialog={group.every(cardScope.version) ? onVersionDialog : undefined}
              />
            );
          })}
        </ul>
      )}
      {cards.hasMore && <div className="backlog-more"><More busy={cards.busy} more={cards.more} /></div>}
      {props.inlineCreate?.(section, cards.refresh)}
    </div>
  );
}

const typeIcons: Record<string, IconName> = {
  эпик: 'bolt', epic: 'bolt', история: 'bookmark', story: 'bookmark', баг: 'bug', bug: 'bug',
  подзадача: 'copy', subtask: 'copy',
};
function BacklogRow({issue, estimation = true, statuses, metric, selected, toggleSelection, childSelection, selectedActions, busy, canDrag, drag,
  dragging, drop, moveUp, moveDown, moveToTop, moveToBottom, moveDialog, epicDialog, versionDialog}: {
  issue: BoardIssue;
  estimation?: boolean;
  statuses: ReadonlyMap<string, Board['statuses'][number]>;
  metric: ReturnType<typeof useBoardEstimate>;
  selected: boolean;
  toggleSelection?: (extend: boolean) => void;
  childSelection?: Pick<BacklogGroupProps,'selected'|'toggleSelection'|'selectionLimit'>;
  selectedActions: BoardIssue[];
  busy?: boolean;
  canDrag: boolean;
  drag: GroupDrag;
  dragging: boolean;
  drop?: (anchors: BacklogAnchors) => void;
  moveUp?: () => void;
  moveDown?: () => void;
  moveToTop?: () => void;
  moveToBottom?: () => void;
  moveDialog?: (issues: BoardIssue[], focusId: string) => void;
  epicDialog?: (issues: BoardIssue[]) => void;
  versionDialog?: (issues: BoardIssue[]) => void;
}) {
  const {t} = useText();
  const estimate = metric.read(issue);
  const selectChild = childSelection?.toggleSelection;
  const [position, setPosition] = useState<'before' | 'after'>();
  const status = statuses.get(issue.statusId);
  const icon = typeIcons[issue.typeName.toLowerCase()] ?? 'checkSquare';
  const actions = [
    {label: 'boards.backlog.move', perform: moveDialog && (() => moveDialog(selectedActions, issue.id))},
    {label: 'boards.backlog.moveUp', perform: moveUp},
    {label: 'boards.backlog.moveDown', perform: moveDown},
    {label: 'boards.backlog.moveToTop', perform: moveToTop},
    {label: 'boards.backlog.moveToBottom', perform: moveToBottom},
    {label: 'boards.backlog.assignEpic', perform: epicDialog && (() => epicDialog(selectedActions))},
    {label: 'boards.versions.assign', perform: versionDialog && (() => versionDialog(selectedActions))},
  ] as const;

  function where(event: DragEvent<HTMLElement>) {
    const box = event.currentTarget.getBoundingClientRect();
    return event.clientY < box.top + box.height / 2 ? 'before' : 'after';
  }
  return (
    <li className="backlog-item">
      <div className="backlog-row" data-backlog-issue={issue.id} data-issue-flagged={issue.flagged || undefined} data-selected={selected || undefined} data-dragging={dragging || undefined}
        data-drop-position={drop ? position : undefined}
        draggable={canDrag && !busy || undefined}
        onDragStart={canDrag ? (event) => {
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setData('text/plain', issue.key);
          drag.onDragStart(issue);
        } : undefined}
        onDragEnd={canDrag ? drag.clearDrag : undefined}
        onDragOver={drop || dragging ? (event) => {
          event.preventDefault();
          event.stopPropagation();
          event.dataTransfer.dropEffect = drop ? 'move' : 'none';
          if (drop) setPosition(where(event));
        } : undefined}
        onDragLeave={(event) => {
          if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setPosition(undefined);
        }}
        onDrop={drop || dragging ? (event) => {
          event.preventDefault();
          event.stopPropagation();
          if (!drop) return;
          const target = where(event);
          setPosition(undefined);
          drop(target === 'before' ? {beforeId: issue.id} : {afterId: issue.id});
        } : undefined}
      >
        {toggleSelection && <label className="backlog-select">
          <input type="checkbox" aria-label={t('boards.backlog.selectIssue', {key: issue.key})}
            className="backlog-checkbox" disabled={busy} checked={selected}
            onChange={event => toggleSelection((event.nativeEvent as MouseEvent).shiftKey)} />
        </label>}
        <span className="backlog-card-type" data-icon={icon} title={issue.typeName}>
          <Icon name={icon} /><span className="sr-only">{issue.typeName}</span>
        </span>
        <Link className="backlog-issue-link" to={issuePage(issue.key)} draggable={false}>
          <code>{issue.key}</code>{issue.flagged && <FlagIndicator />}<span>{issue.title}</span>
        </Link>
        <div className="backlog-card-meta">
          {issue.epicName && <span className="backlog-epic-tag issue-extras-epic-tag" title={issue.epicName}>
            {issue.epicColor && <EpicSwatch value={issue.epicColor} />}{issue.epicName}
          </span>}
          {status ? <IssueStatusPill status={status} /> : <span className="issue-status" data-category={issue.statusCategory}>{t('boards.backlog.unmappedStatus')}</span>}
          {estimation && estimate !== null && <span className="backlog-card-points" title={metric.label}>{metric.format(estimate)}</span>}
          <span className="backlog-card-avatar" title={issue.assigneeName ?? t('issues.unassigned')}>
            {issue.assigneeName ? <Avatar name={issue.assigneeName} /> : <Icon name="profile" />}
          </span>
        </div>
        {(moveDialog || epicDialog || versionDialog) && (
          <details className="backlog-card-actions">
            <summary className="icon-btn" aria-label={t('boards.backlog.actions', {key: issue.key})}>
              <Icon name="dots" />
            </summary>
            <div className="popover">
              {actions.map(({label, perform}) => perform && (
                <button type="button" key={label} disabled={busy} onClick={(event) => {
                  const menu = event.currentTarget.closest('details');
                  const trigger = menu?.querySelector('summary');
                  if (menu) menu.open = false;
                  trigger?.focus();
                  perform();
                }}>{t(label)}</button>
              ))}
            </div>
          </details>
        )}
      </div>
      {!!issue.fields?.length && <div className="backlog-extra-fields"><BoardCardFields fields={issue.fields} /></div>}
      {!!issue.subtasks?.length && (
        <ul className="backlog-subtasks">
          {issue.subtasks.map((child) => (
            <BacklogRow key={child.id} issue={child} statuses={statuses} metric={metric} estimation={estimation}
              selected={childSelection?.selected.has(child.id) ?? false} childSelection={childSelection}
              toggleSelection={selectChild && childSelection && (childSelection.selected.has(child.id) ||
                childSelection.selected.size < childSelection.selectionLimit)
                ? extend => selectChild(child, issue.subtasks ?? [], extend) : undefined}
              selectedActions={[]} canDrag={false} drag={drag} dragging={false} />
          ))}
        </ul>
      )}
    </li>
  );
}
