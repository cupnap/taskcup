import { useRef, useState, type FormEvent } from 'react';
import { boardQuickFilterLimit, type Board, type BoardLocation, type BoardPresentation, type BoardSwimlanes, type Project, type UpdateBoard } from '@taskcup/shared';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Field, Input, Notice } from '../../ui/components';
import { usePages, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { IssueDialog, IssueStatusPill } from '../issues/common';
import { QueryEditor } from '../query/QueryEditor';
import { deleteBoard, saveBoard } from './api';
import { BoardAdministratorsField, BoardFilterField, BoardLocationField } from './BoardComposition';

import {BoardPresentationSettings} from './BoardPresentationSettings';

type ColumnDraft = {key: string; id?: string; name: string; statusIds: string[]; wipLimit: string; wipMinimum: string};
type FilterDraft = {key: string; id?: string; name: string; q: string};

const laneKinds = ['none', 'assignee', 'epic', 'priority', 'project', 'story', 'subtask', 'query'] as const;

export function BoardSettings({board, close, refresh, deleted, saved}: {
  board: Board; close: () => void; refresh: () => void; deleted?: () => void; saved?: (board: Board) => void;
}) {
  const {t} = useText();
  const {user} = useSession();
  const task = useTask();
  const removal = useTask();
  const [confirm, setConfirm] = useState(false);
  const [filterId, setFilterId] = useState(board.filterId ?? '');
  const [location, setLocation] = useState<BoardLocation | undefined>(() =>
    board.location ?? (!board.filterId && board.projectId ? {kind:'project', id:board.projectId} : undefined));
  const [administratorIds, setAdministratorIds] = useState(board.administratorIds ?? []);
  const [administratorGroupIds, setAdministratorGroupIds] = useState(board.administratorGroupIds ?? []);
  const projectNames = usePages<Project>(board.filterId ? '/projects' : null);
  const keys = new Map(projectNames.items.map(({id,key}) => [id,key]));
  const [version] = useState(board.version);
  const [name, setName] = useState(board.name);
  const [swimlanes, setSwimlanes] = useState(board.swimlanes);
  const [presentation, setPresentation] = useState<BoardPresentation>(board.presentation ?? {});
  const changePresentation = (next: Partial<BoardPresentation>) => setPresentation(current => ({...current, ...next}));
  const [hideDoneAfterDays, setHideDoneAfterDays] = useState(board.hideDoneAfterDays == null ? '' : String(board.hideDoneAfterDays));
  const [backlog, setBacklog] = useState(board.columns.find((column) => column.backlog)?.id ?? '');
  const [columns, setColumns] = useState<ColumnDraft[]>(() => board.columns.map((column) => ({
    key: column.id, id: column.id, name: column.name, statusIds: column.statusIds,
    wipLimit: column.wipLimit === null ? '' : String(column.wipLimit),
    wipMinimum: column.wipMinimum == null ? '' : String(column.wipMinimum),
  })));
  const [filters, setFilters] = useState<FilterDraft[]>(() =>
    board.quickFilters.map((filter) => ({...filter, key: filter.id})),
  );
  const nextKey = useRef(0);
  const form = useRef<HTMLFormElement>(null);
  const mapping = new Map(columns.flatMap((column) => column.statusIds.map((id) => [id, column.key] as const)));
  const stale = version !== board.version;
  const missingFilter = board.filterMissing && filterId === board.filterId;

  function edit(key: string, fields: Partial<Pick<ColumnDraft, 'name' | 'wipLimit' | 'wipMinimum'>>) {
    setColumns((current) => current.map((column) => column.key === key ? {...column, ...fields} : column));
  }

  function add() {
    const key = 'draft-' + nextKey.current++;
    setColumns((current) => [...current, {key, name: t('boards.settingsNewColumn'), statusIds: [], wipLimit: '', wipMinimum: ''}]);
  }

  function remove(key: string) {
    setColumns((current) => current.filter((column) => column.key !== key));
    if (backlog === key) setBacklog('');
  }

  function shift(index: number, distance: -1 | 1) {
    setColumns((current) => {
      const next = [...current];
      [next[index], next[index + distance]] = [next[index + distance]!, next[index]!];
      return next;
    });
  }

  function mapStatus(statusId: string, key: string) {
    setColumns((current) => current.map((column) => {
      const ids = column.statusIds.filter((id) => id !== statusId);
      return {...column, statusIds: column.key === key ? [...ids, statusId] : ids};
    }));
  }

  function addFilter() {
    const key = 'draft-' + nextKey.current++;
    setFilters((current) => [...current, {key, name: '', q: ''}]);
  }

  function editFilter(key: string, fields: Partial<Pick<FilterDraft, 'name' | 'q'>>) {
    setFilters((current) => current.map((filter) => filter.key === key ? {...filter, ...fields} : filter));
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (task.busy || stale || missingFilter) return;
    const input: UpdateBoard = {
      name, version, swimlanes, presentation,
      ...(board.kind !== 'scrum' ? {hideDoneAfterDays: hideDoneAfterDays === '' ? null : Number(hideDoneAfterDays)} : {}),
      filterId: filterId || null,
      ...(location?.kind !== board.location?.kind || location?.id !== board.location?.id ? {location} : {}),
      administratorIds, administratorGroupIds,
      columns: columns.map((column) => ({
        id: column.id, name: column.name, statusIds: board.filterId && !filterId
          ? column.statusIds.filter(id => board.statuses.some(status => status.id === id && status.projectId === board.projectId))
          : column.statusIds,
        wipLimit: column.wipLimit === '' ? null : Number(column.wipLimit),
        wipMinimum: column.wipMinimum === '' ? null : Number(column.wipMinimum),
        backlog: board.kind === 'kanban' && column.key === backlog,
      })),
      quickFilters: filters.map(({id, name, q}) => ({id, name, q})),
    };
    void task.run(async () => {
      const updated = await saveBoard(board.id, input);
      refresh();
      close();
      saved?.(updated);
    });
  }

  if (confirm) return (
    <IssueDialog key="delete" title={t('boards.composition.deleteBoard')} close={() => {if (!removal.busy) setConfirm(false);}}>
      <div className="stack">
        <p>{t('boards.composition.deleteBoardBody', {name:board.name})}</p>
        <Notice error={stale ? 'BOARD_VERSION_CONFLICT' : removal.error} />
        <div className="button-row board-dialog-actions">
          <button type="button" className="btn" data-initial-focus disabled={removal.busy} onClick={() => setConfirm(false)}>
            {t('issues.cancel')}
          </button>
          <button type="button" className="btn board-danger" disabled={removal.busy || stale} onClick={() => {
            void removal.run(async () => {
              await deleteBoard(board.id, version);
              close();
              if (deleted) deleted();
              else refresh();
            });
          }}>{t('boards.composition.deleteBoard')}</button>
        </div>
      </div>
    </IssueDialog>
  );

  return (
    <IssueDialog key="settings" title={t('boards.settings')} close={() => {if (!task.busy) close();}}>
      <form ref={form} className="board-dialog-content board-settings" onSubmit={submit}>
        <div className="board-settings-general">
          <Input value={name} label={t('boards.settingsName')} maxLength={120} required data-initial-focus
            onChange={(event) => setName(event.target.value)} />
          <Field label={t('boards.settingsSwimlanes')}>
            <select value={swimlanes} onChange={(event) => setSwimlanes(event.target.value as BoardSwimlanes)}>
              {laneKinds.map((kind) => <option key={kind} value={kind}>{t(`boards.settingsSwimlanes.${kind}`)}</option>)}
            </select>
          </Field>
        </div>
        {board.kind !== 'scrum' && <div className="board-settings-section">
          <Input label={t('boards.settingsHideDone')} type="number" min={1} max={3650} step={1}
            value={hideDoneAfterDays} onChange={(event) => setHideDoneAfterDays(event.target.value)} />
          <p className="muted">{t('boards.settingsHideDoneHint')}</p>
        </div>}
        <BoardPresentationSettings board={board} swimlanes={swimlanes} value={presentation} change={changePresentation}
          run={() => form.current?.requestSubmit()} />
        <section className="board-settings-section board-composition-grid">
          {board.kind !== 'business' && <BoardFilterField value={filterId} change={setFilterId} required={!board.projectId} missing={missingFilter} />}
          {user && <BoardLocationField value={location} change={setLocation}
            ownId={user.id} projectId={board.projectId ?? board.statuses.find(({projectId}) => projectId)?.projectId ?? ''} />}
        </section>
        <section className="board-settings-section">
          <h3>{t('boards.composition.administrators')}</h3>
          <p className="muted board-administrators-hint">{t('boards.composition.administratorsHint')}</p>
          <div className="board-composition-grid">
            <BoardAdministratorsField boardId={board.id} kind="user" value={administratorIds} change={setAdministratorIds}
              initial={board.administrators?.filter(({kind}) => kind === 'user')} />
            <BoardAdministratorsField boardId={board.id} kind="group" value={administratorGroupIds} change={setAdministratorGroupIds}
              initial={board.administrators?.filter(({kind}) => kind === 'group')} />
          </div>
        </section>
        <section className="board-settings-section">
          <div className="board-settings-section-title">
            <h3>{t('boards.settingsColumns')}</h3>
            {board.kind !== 'business' && <button type="button" className="btn" disabled={columns.length === 50} onClick={add}>
              <Icon name="plus" />{t('boards.settingsAddColumn')}
            </button>}
          </div>
          <ol className="board-settings-columns">
            {columns.map((column, index) => (
              <li key={column.key}>
                <Input label={t('boards.settingsColumnName')} value={column.name} maxLength={120} required readOnly={board.kind === 'business'}
                  onChange={(event) => edit(column.key, {name: event.target.value})} />
                <Input label={t('boards.settingsWipMinimum')} type="number" min={0}
                  max={column.wipLimit === '' ? 2147483647 : Number(column.wipLimit)} step={1}
                  value={column.wipMinimum} onChange={(event) => edit(column.key, {wipMinimum: event.target.value})} />
                <Input label={t('boards.settingsWip')} type="number" min={column.wipMinimum === '' ? 0 : Number(column.wipMinimum)} max={2147483647} step={1}
                  value={column.wipLimit} onChange={(event) => edit(column.key, {wipLimit: event.target.value})} />
                <div className="board-settings-column-actions">
                  <button type="button" className="icon-btn board-settings-up" disabled={index === 0}
                    aria-label={t('boards.settingsEarlier', {name: column.name})} onClick={() => shift(index, -1)}>
                    <Icon name="down" />
                  </button>
                  <button type="button" className="icon-btn" disabled={index === columns.length - 1}
                    aria-label={t('boards.settingsLater', {name: column.name})} onClick={() => shift(index, 1)}>
                    <Icon name="down" />
                  </button>
                  {board.kind !== 'business' && <button type="button" className="icon-btn" disabled={columns.length === 1}
                    aria-label={t('boards.settingsRemoveColumn', {name: column.name})} onClick={() => remove(column.key)}>
                    <Icon name="close" />
                  </button>}
                </div>
              </li>
            ))}
          </ol>
          {board.kind === 'kanban' && (
            <Field label={t('boards.settingsBacklog')} hint="boards.settingsBacklogHint">
              <select value={backlog} onChange={(event) => setBacklog(event.target.value)}>
                <option value="">{t('boards.settingsNoBacklog')}</option>
                {columns.map((column) => <option key={column.key} value={column.key}>{column.name}</option>)}
              </select>
            </Field>
          )}
        </section>
        {board.kind !== 'business' && <section className="board-settings-section">
          <h3>{t('boards.settingsStatuses')}</h3>
          <ul className="board-settings-statuses">
            {board.statuses.map((status) => (
              <li key={status.id}>
                <span className="board-status-label">
                  <IssueStatusPill status={status} />
                  {status.projectId && keys.get(status.projectId) && <code>{keys.get(status.projectId)}</code>}
                </span>
                <select aria-label={t('boards.settingsStatusColumn', {status: status.name})}
                  value={mapping.get(status.id) ?? ''} onChange={(event) => mapStatus(status.id, event.target.value)}>
                  <option value="">{t('boards.settingsUnmapped')}</option>
                  {columns.map((column) => <option key={column.key} value={column.key}>{column.name}</option>)}
                </select>
              </li>
            ))}
          </ul>
        </section>}
        <section className="board-settings-section">
          <div className="board-settings-section-title">
            <h3>{t('boards.settingsQuickFilters')}</h3>
            <button type="button" className="btn" disabled={filters.length >= boardQuickFilterLimit} onClick={addFilter}>
              <Icon name="plus" />{t('boards.settingsAddFilter')}
            </button>
          </div>
          {filters.length > 0 && <ol className="board-settings-filters">
            {filters.map((filter) => <li key={filter.key}>
              <Input label={t('boards.settingsFilterName')} value={filter.name} maxLength={120} required
                onChange={(event) => editFilter(filter.key, {name: event.target.value})} />
              <button type="button" className="icon-btn"
                aria-label={t('boards.settingsRemoveFilter', {name: filter.name || t('boards.settingsFilterName')})}
                onClick={() => setFilters((current) => current.filter(({key}) => key !== filter.key))}>
                <Icon name="close" />
              </button>
              <QueryEditor value={filter.q} required maxLength={8192} run={() => form.current?.requestSubmit()}
                change={(q) => editFilter(filter.key, {q})} />
            </li>)}
          </ol>}
        </section>
        <Notice error={stale ? 'BOARD_VERSION_CONFLICT' : task.error} />
        <div className="button-row board-dialog-actions board-settings-actions">
          <button className="btn board-danger" type="button" disabled={task.busy || stale} onClick={() => setConfirm(true)}>
            {t('boards.composition.deleteBoard')}
          </button>
          <button className="btn" type="button" disabled={task.busy} onClick={close}>{t('issues.cancel')}</button>
          <button className="btn primary" type="submit" disabled={task.busy || stale || missingFilter}>{t('workspace.save')}</button>
        </div>
      </form>
    </IssueDialog>
  );
}
