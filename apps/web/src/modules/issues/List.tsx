import {emptyGroups,groupIssues,groupNames,useListGrouping} from './list-grouping';
import {ListCategoryFilters} from './ListCategoryFilters';
import {RegionalTimestamp} from '../../ui/RegionalTimestamp';
import { useEffect, useRef, useState, type CSSProperties, type DragEventHandler, type ReactElement, type ReactNode, type Ref } from 'react';
import { Link, useOutletContext, useSearchParams } from 'react-router-dom';
import {
  issueKeySchema, issueListGroupingSchema, issueRankSchema, issueSortSchema,
  type IssueListItem, type IssueOptions, type IssueSummary, type Project,
} from '@taskcup/shared';
import {send} from '../../client';
import {useDemoMode} from '../demo/Demo';
import { useText, type MessageKey } from '../../i18n';
import { useProjectEvents } from '../../realtime';
import { Avatar, Loading, Notice } from '../../ui/components';
import { codeOf, usePages, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { personLabel } from '../../ui/identity';
import { useDelayed, useIssueMembers, useIssueOptions } from './api';
import { useLiveIssueList } from './liveList';
import { issueColumns, type IssueColumn } from './extensions';
import { isTyping, IssuePriorityBadge, IssueStatusPill, IssueTypeBadge, More } from './common';
import { IssueCard } from './Card';
import { useKeyboardCommand } from '../keyboard/commands';
import { useIssueBrowseLink, useIssueNavigation } from './keyboard-navigation';
import { openIssueCreator } from './create-request';
import { ExportLink } from '../query/ExportLink';
import { listSearchLink, simpleTql } from '../query/editor';
import {BulkArchiveDialog, BulkCreateDialog} from '../issue-ops/Lists';
import {statePage} from '../issue-ops/api';
import {BulkEntry, BulkSelectAll, BulkSelectIssue, useBulkSelection, useCanBulk} from '../bulk/Selection';
import { InlineIssueCreate } from '../views/InlineCreate';
import { editableListField, ListEditableCell } from '../views/ListEdit';
import './list-views.css';

const filters = ['q', 'statusId', 'assigneeId', 'typeId', 'priorityId', 'label', 'categoryId'] as const;
type Filter = typeof filters[number];
type SortField = typeof issueSortSchema.options[number];
type Column = Exclude<SortField, 'rank' | 'category'> | 'labels' | 'author';
const allColumns: Column[] = [
  'number', 'title', 'status', 'type', 'priority', 'assignee', 'updatedAt',
  'labels', 'dueDate', 'author', 'createdAt', 'resolvedAt',
];
const defaults = new Set(allColumns.slice(0, 7));
const keyColumns = new Set<Column>(['number', 'title']);
const field = (key: Column): MessageKey => `issues.field.${key}`;
const dragType = 'application/x-taskcup-list-rank';
const defaultRank = (issue: IssueSummary) => issue.number.toString(16).padStart(8,'0') + '0000000000000000';
const issueRank = (issue: IssueSummary) => typeof issue.extensions?.rank === 'string' ? issue.extensions.rank : defaultRank(issue);

export function IssueList() {
  const {t, locale} = useText();
  const demo = useDemoMode();
  const {project, base} = useOutletContext<{project: Project; base: string}>();
  const [params, setParams] = useSearchParams();
  const {selectedGroup,explicitGroup,groupingReady,groupTask,groupError,chooseGroup} = useListGrouping(params,setParams);
  const categoryAccess = !demo && project.actions.includes('categories.view');
  const group = selectedGroup === 'category' && !categoryAccess ? null : selectedGroup;
  const [categoryRevision, setCategoryRevision] = useState(0);
  const categoryFilter = params.get('categoryId') ?? '';
  const parsedSort = issueSortSchema.safeParse(params.get('sort'));
  const grouped = group === 'category';
  const sort = grouped ? 'category' : parsedSort.success ? parsedSort.data : 'number';
  const direction = params.get('direction') === 'asc' ? 'asc' : 'desc';
  const hierarchy = params.get('hierarchy') === 'true';
  const anyFilter = filters.some((key) => params.has(key));
  const parsedKey = issueKeySchema.safeParse(params.get('issue'));
  const openKey = parsedKey.success ? parsedKey.data : undefined;
  const custom = params.get('columns')?.split(',');
  const available = [
    ...allColumns.map((id) => ({id, label: field(id), required: keyColumns.has(id), defaultVisible: defaults.has(id), Cell: undefined})),
    ...issueColumns.filter(({id}) => id !== 'category' || categoryAccess).map((column) => ({...column, required: false})),
  ];
  const columns = available.filter(({id, required, defaultVisible}) =>
    required || (custom ? custom.includes(id) : defaultVisible),
  );

  const delayed = useDelayed(params.get('q') ?? '');
  const label = useDelayed(params.get('label') ?? '');
  const extensionFields = new Set(columns.filter(({Cell}) => !!Cell).map(({id}) => id));
  if (sort === 'rank') extensionFields.add('rank');
  const query = new URLSearchParams({sort, direction, extensionFields: [...extensionFields].sort().join(',')});
  if (hierarchy) query.set('hierarchy', anyFilter ? 'all' : 'roots');
  if (group) query.set('groupBy', group);
  for (const filter of filters) {
    if (filter === 'categoryId' && !categoryAccess) continue;
    const value = filter === 'q' ? delayed : filter === 'label' ? label : params.get(filter);
    if (value?.trim()) query.set(filter, value.trim());
  }
  const result = useLiveIssueList(groupingReady || explicitGroup ? base + '/issues?' + query : null);
  const canBulk = useCanBulk() && !project.archived;
  const [relationVersion, refreshRelations] = useState(0);
  const [dragged, setDragged] = useState<{issueId: string; expectedRank: string}>();
  const rankTask = useTask();
  const rankMode = !demo && sort === 'rank' && !group && !hierarchy && !project.archived && project.actions.includes('board.rank');
  const byRank = (a: IssueListItem, b: IssueListItem) => {
    const left = issueRank(a);
    const right = issueRank(b);
    return (left === right ? 0 : left < right ? -1 : 1) * (direction === 'asc' ? 1 : -1);
  };
  const rows = sort === 'rank' ? [...result.items].sort(byRank) : result.items;
  const groups = groupIssues(rows, group, locale);
  const visibleRoots = new Set(rows.map(({id}) => id));
  const selection = useBulkSelection(project.id + '?' + query,rows);
  const span = columns.length + (canBulk ? 1 : 0) + (rankMode ? 1 : 0);
  const options = useIssueOptions(project.id);
  const resync = () => {
    result.resync();
    options.refresh();
    if (hierarchy) refreshRelations(value => value + 1);
  };
  useProjectEvents(project.id, (event) => {
    if (event.type === 'categories.changed') {
      setCategoryRevision(value => value + 1);
      if (event.payload.operation === 'retired' && event.payload.categoryId === categoryFilter) update({categoryId:''},true);
      resync();
    }
    if (event.type === 'issue.created' || event.type === 'issue.updated' || event.type === 'issue.deleted' ||
        event.type === 'issue-ops.archived' || event.type === 'issue-ops.restored' || event.type === 'board.rank.rebalanced') {
      result.refresh(event.payload.issueId);
      if (hierarchy) refreshRelations(value => value + 1);
    }
    if (event.type === 'issue-ops.bulk.created') result.refreshMany(event.payload.issueIds);
    if (event.type === 'issue-ops.bulk.archived' || event.type === 'workflow.published' || event.type === 'issue-config.project.changed' ||
        event.type === 'permissions.changed' || event.type === 'components.changed' || event.type === 'sprint.changed' ||
        event.type === 'releases.changed' || event.type === 'releases.assignments.changed') resync();
  }, resync);
  function update(values: Record<string, string>, replace = false) {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(values)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    setParams(next, {replace, preventScrollReset: true});
  }

  function rank({issueId, expectedRank}: {issueId: string; expectedRank: string}, anchorId: string, above: boolean) {
    if (rankTask.busy || issueId === anchorId) return;
    const anchor = direction === 'asc' ? above : !above;
    void rankTask.run(async () => {
      try {
        await send<void>(base + '/issue-rank', 'POST', issueRankSchema,
          {issueId, expectedRank, ...(anchor ? {beforeId: anchorId} : {afterId: anchorId})});
      } catch (error) {
        if (codeOf(error) === 'ISSUE_RANK_STALE') result.resync();
        throw error;
      }
      result.refresh(issueId);
    });
  }

  const loadMore = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const sentinel = loadMore.current;
    if (!sentinel || !result.hasMore || result.busy || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) result.more();
    }, {rootMargin: '160px'});
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [result.hasMore, result.busy, result.more]);

  const previous = useRef<HTMLElement | null>(null);
  const issueTable = useRef<HTMLTableElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const browseLink = useIssueBrowseLink(result.items);
  function openIssue(key: string, button: HTMLElement) {
    previous.current = button;
    update({issue: key});
  }
  useIssueNavigation(result.items.length > 0, offset => {
    const active = result.items.findIndex(issue => issue.key === openKey);
    const index = active < 0 ? (offset > 0 ? 0 : result.items.length - 1) : active + offset;
    const next = result.items[index];
    if (!next) {
      if (offset > 0 && result.hasMore && !result.busy) result.more();
      return;
    }
    const row = issueTable.current?.querySelector('tr[data-issue-key="' + CSS.escape(next.key) + '"]');
    const button = row?.querySelector<HTMLButtonElement>('.issue-title-link');
    if (button) {
      button.scrollIntoView({block: 'nearest', inline: 'nearest'});
      openIssue(next.key, button);
    }
  });
  function close() {
    update({issue: ''}, true);
    window.requestAnimationFrame(() => previous.current?.focus());
  }
  useKeyboardCommand({
    id: 'focus-issue-search', label: t('issues.focusSearch'), keys: 'f', group: 'navigation', run: () => search.current?.focus(),
  });
  useKeyboardCommand(result.items.length && !openKey ? {
    id: 'open-selected-issue', label: t('issues.openSelected'), keys: 'o', group: 'navigation',
    run: () => {
      const active = document.activeElement?.closest('tr');
      const row = active?.hasAttribute('data-issue-key') && issueTable.current?.contains(active)
        ? active : issueTable.current?.querySelector('tr[data-issue-key]');
      row?.querySelector<HTMLButtonElement>('.issue-title-link')?.click();
    },
  } : undefined);
  useKeyboardCommand(openKey ? {
    id: 'back-to-issue-results', label: t('issues.backToResults'), keys: 'u', group: 'navigation', run: close,
  } : undefined);
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {if (openKey) panel.current?.focus();}, [openKey]);
  useEffect(() => {
    if (!openKey) return;
    function escape(event: KeyboardEvent) {
      if (event.code === 'Escape' && !event.defaultPrevented && !isTyping(event.target) && !document.querySelector('dialog[open]')) {
        event.preventDefault();
        close();
      }
    }
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  });
  const [operation, setOperation] = useState<'archive' | 'create'>();
  const operationMenu = useRef<HTMLDetailsElement>(null);
  const openOperation = (operation: 'archive' | 'create') => {
    if (operationMenu.current) operationMenu.current.open = false;
    operationMenu.current?.querySelector('summary')?.focus();
    setOperation(operation);
  };
  return (
    <section className="issue-list" aria-label={t('issues.listFor', {project: project.name})}>
      <div className="issue-list-heading">
        <h2>{t('issues.list')}</h2>
        <div className="issue-actions">
          <Link to={listSearchLink(project, params)} className="btn" aria-label={t('query.advancedTql')}>{t('query.language')}</Link>
          {!demo && <ExportLink q={simpleTql(project.key, params)} projectId={project.id}
            columns={columns.filter(({Cell, id}) => !Cell || id === 'category').map(({id}) => id === 'number' ? 'key' : id === 'category' ? 'issueCategory' : id).join(',')} />}
          {!demo && <details className="issue-column-picker ops-list-actions" ref={operationMenu}>
            <summary className="btn" aria-label={t('issue-ops.listActions')}><Icon name="dots"/></summary>
            <div>
              <Link to={statePage(project.id,'archive')}>{t('issue-ops.archiveTitle')}</Link>
              {project.actions.includes('issue-ops.trash.view') && <Link to={statePage(project.id,'trash')}>{t('issue-ops.trash')}</Link>}
              {!project.archived && project.actions.includes('issue-ops.archive') &&
                <button type="button" onClick={() => openOperation('archive')}>{t('issue-ops.bulkArchive')}</button>}
              {!project.archived && project.actions.includes('issue.create') &&
                <button type="button" onClick={() => openOperation('create')}>{t('issue-ops.createMany')}</button>}
            </div>
          </details>}
          <details className="issue-column-picker">
            <summary className="btn"><Icon name="settings" />{t('issues.columns')}</summary>
            <div>
              {available.filter(({required}) => !required).map(({id, label}) => (
                <label key={id}>
                  <input type="checkbox" checked={columns.some((column) => column.id === id)} onChange={(event) => {
                    const selected = new Set(columns.map((column) => column.id));
                    if (event.target.checked) selected.add(id);
                    else selected.delete(id);
                    update({columns: available.filter((entry) => selected.has(entry.id)).map((entry) => entry.id).join(',')}, true);
                  }} />
                  <span>{t(label)}</span>
                </label>
              ))}
              {!demo && project.actions.includes('categories.manage') && <Link to={'/projects/' + project.id + '/settings/categories'}>
                {t('categories.manage')}
              </Link>}
            </div>
          </details>
        </div>
      </div>
      <IssueFilters
        projectId={project.id}
        searchRef={search}
        options={options}
        params={params}
        update={(key, value) => update({[key]: value}, key === 'q' || key === 'label')}
        clear={anyFilter ? () => update(Object.fromEntries(filters.map((key) => [key, '']))) : undefined}
      />
      <div className="list-view-tools">
        <label>
          <span>{t('views-list.group')}</span>
          <select value={group ?? ''} onChange={event => chooseGroup(event.target.value)}
            disabled={!groupingReady} aria-busy={groupTask.busy || undefined}>
            <option value="">{t('views-list.flat')}</option>
            {issueListGroupingSchema.options.filter(value => categoryAccess || value !== 'category').map(value => <option key={value} value={value}>{t(groupNames[value])}</option>)}
          </select>
        </label>
        <label className="list-view-check">
          <input type="checkbox" checked={hierarchy} onChange={event => update({hierarchy: event.target.checked ? 'true' : ''})} />
          {t('views-list.hierarchy')}
        </label>
        <button type="button" className="btn" aria-pressed={sort === 'rank'}
          onClick={() => update(sort === 'rank' ? {sort:'number',direction:'desc'} : {sort:'rank',direction:'asc'})}>
          <Icon name="ranking" />{t('views-list.rank')}
        </button>
      </div>
      <Notice error={groupError} />
      {!project.archived && project.actions.includes('issue.create') && <InlineIssueCreate key={project.id}
        projectId={project.id} created={issue => {
          if (!('hiddenBySecurity' in issue)) result.refresh(issue.id);
        }} />}
      <Notice error={rankTask.error} />
      {categoryAccess && <ListCategoryFilters projectId={project.id} base={base} revision={categoryRevision}
        categoryFilter={categoryFilter} grouped={grouped} choose={categoryId=>update({categoryId})}
        group={enabled=>update(enabled ? {group:'category',direction:'asc'} : {group:''})} />}
      <BulkEntry enabled={canBulk} ids={[...selection.selected]} clear={selection.clear}
        complete={() => {selection.clear(); resync();}} />
      <Notice error={result.error} />
      {!result.loaded && !result.error && <Loading />}
      {result.loaded && result.items.length === 0 && (
        <div className="empty">
          <span className="empty-icon"><Icon name="book" /></span>
          <h3>{t(anyFilter ? 'issues.noMatches' : 'issues.empty')}</h3>
          {!anyFilter && project.actions.includes('issue.create') && (
            <>
              <p>{t('issues.emptyHint')}</p>
              <button type="button" className="btn primary" onClick={() => openIssueCreator({projectId: project.id})}>
                <Icon name="plus" />{t('issues.createFirst')}
              </button>
            </>
          )}
        </div>
      )}
      {result.items.length > 0 && (
        <>
          <p className="issue-scroll-hint">{t('issues.scrollTable')}</p>
          <div className="issue-table-wrap" role="region" aria-label={t('issues.tableFor', {project: project.name})} tabIndex={0}>
            <table className="issue-table" ref={issueTable}>
              <caption className="sr-only">{t('issues.listFor', {project: project.name})}</caption>
              <thead>
                <tr>
                  {canBulk && <th scope="col" className="bulk-table-select">
                    <BulkSelectAll loaded={result.items} selected={selection.selected} change={selection.toggleLoaded} />
                  </th>}
                  {columns.map(({id: name, label, Cell}) => {
                    const sortable = issueSortSchema.safeParse(name);
                    const canSort = (!Cell || name === 'category') && sortable.success;
                    return (
                      <th
                        key={name}
                        className={'issue-col-' + name}
                        scope="col"
                        aria-sort={sort === name ? (direction === 'asc' ? 'ascending' : 'descending') : undefined}
                      >
                        {canSort ? (
                          <button type="button" onClick={() => update({
                            sort: sortable.data,
                            direction: sort === name && direction === 'asc' ? 'desc' : 'asc',
                            group: '',
                          })}>
                            {t(label)}
                            {sort === name && <span data-direction={direction}><Icon name="down" /></span>}
                          </button>
                        ) : t(label)}
                      </th>
                    );
                  })}
                  {rankMode && <th scope="col"><span className="sr-only">{t('views-list.rank')}</span></th>}
                </tr>
              </thead>
              {groups.map(({id, label, items}) => <tbody key={id}>
                {group && <tr className="list-group-heading"><th scope="rowgroup" colSpan={span}>
                  {label ?? t(emptyGroups[group] ?? 'issues.none')}
                </th></tr>}
                {items.map((issue, index) => {
                  const before = items[index - 1];
                  const after = items[index + 1];
                  const move = {issueId: issue.id, expectedRank: issueRank(issue)};
                  const ctx = {project, base, query: query.toString(), columns, openKey, hierarchy, visibleRoots,
                    options: options.data, revision: relationVersion, span,
                    bulk: canBulk ? {selected: selection.selected, toggle: selection.toggle} : undefined,
                    open: (key: string, element: HTMLElement) => {
                      previous.current = element;
                      update({issue: key});
                    }};
                  return <ListTreeRow key={issue.id} issue={issue} ctx={ctx} changed={() => result.refresh(issue.id)}
                    rankControl={rankMode ? <div className="list-rank-controls" aria-label={t('views-list.rankActions', {key: issue.key})}
                      role="group">
                      <button type="button" className="icon-btn list-rank-up" disabled={!before || rankTask.busy}
                        aria-label={t('views-list.moveEarlier', {key: issue.key})} onClick={() => before && rank(move, before.id, true)}>
                        <Icon name="down" />
                      </button>
                      <button type="button" className="icon-btn" disabled={!after || rankTask.busy}
                        aria-label={t('views-list.moveLater', {key: issue.key})} onClick={() => after && rank(move, after.id, false)}>
                        <Icon name="down" />
                      </button>
                      <span className="list-rank-handle" draggable={!rankTask.busy} onDragStart={event => {
                        setDragged(move);
                        event.dataTransfer.effectAllowed = 'move';
                        event.dataTransfer.setData(dragType, issue.id);
                      }} onDragEnd={() => setDragged(undefined)}>
                        <Icon name="ranking" />
                      </span>
                    </div> : undefined}
                    onDragOver={rankMode && dragged && dragged.issueId !== issue.id ? event => {
                      if (!event.dataTransfer.types.includes(dragType)) return;
                      event.preventDefault();
                      event.dataTransfer.dropEffect = 'move';
                    } : undefined}
                    onDrop={rankMode && dragged ? event => {
                      event.preventDefault();
                      const bounds = event.currentTarget.getBoundingClientRect();
                      rank(dragged, issue.id, event.clientY < bounds.top + bounds.height / 2);
                      setDragged(undefined);
                    } : undefined} />;
                })}
              </tbody>)}
            </table>
          </div>
        </>
      )}
      {result.hasMore && <div ref={loadMore} className="issue-list-footer"><More busy={result.busy} more={result.more} /></div>}
      {operation === 'archive' && <BulkArchiveDialog project={project} query={simpleTql(project.key,params)} close={() => setOperation(undefined)}/>}
      {operation === 'create' && <BulkCreateDialog project={project} close={() => setOperation(undefined)} created={items => result.refreshMany(items.map(({id}) => id))}/>}
      {openKey && (
        <aside
          ref={panel}
          role="dialog"
          tabIndex={-1}
          aria-label={t('issues.issuePanel', {key: openKey})}
          className="issue-side-panel"
        >
          <IssueCard key={openKey} issueKey={openKey} compact close={close} changed={result.refresh} browseLink={browseLink} />
        </aside>
      )}
    </section>
  );
}

type ListRowContext = {
  project: Project;
  base: string;
  query: string;
  columns: readonly {id: string; Cell?: IssueColumn['Cell']}[];
  openKey?: string;
  hierarchy: boolean;
  visibleRoots: ReadonlySet<string>;
  options?: IssueOptions;
  revision: number;
  span: number;
  bulk?: {selected: ReadonlySet<string>; toggle: Parameters<typeof BulkSelectIssue>[0]['change']};
  open: (key: string, element: HTMLElement) => void;
};

function ListTreeRow({issue, ctx, depth = 0, changed, rankControl, onDragOver, onDrop}: {
  issue: IssueListItem; ctx: ListRowContext; depth?: number; changed: () => void;
  rankControl?: ReactElement; onDragOver?: DragEventHandler<HTMLTableRowElement>; onDrop?: DragEventHandler<HTMLTableRowElement>;
}) {
  const {t} = useText();
  const [expanded, setExpanded] = useState(false);
  const [revision, refresh] = useState(0);
  const browse = expanded && ctx.hierarchy && issue.hasChildren;
  const query = new URLSearchParams(ctx.query);
  query.delete('hierarchy');
  query.set('parentId', issue.id);
  const children = usePages<IssueListItem>(browse ? ctx.base + '/issues?' + query : null, ctx.revision + revision);
  const nested = children.items.filter(child => !ctx.visibleRoots.has(child.id));
  return <>
    <tr data-issue-key={issue.key} data-current={issue.key === ctx.openKey || undefined} data-nested={depth > 0 || undefined}
      data-bulk-selected={ctx.bulk?.selected.has(issue.id) || undefined} onDragOver={onDragOver} onDrop={onDrop}>
      {ctx.bulk && <td className="bulk-table-select">
        <BulkSelectIssue issue={issue} selected={ctx.bulk.selected} change={ctx.bulk.toggle} />
      </td>}
      {ctx.columns.map(({id, Cell}) => {
        const action = editableListField(id);
        const value = Cell ? <Cell issue={issue} project={ctx.project} refresh={changed} /> : <IssueCell detail={issue} column={id as Column}
          open={element => ctx.open(issue.key, element)} />;
        return <td key={id} className={'issue-col-' + id}>
          {id === 'number' && ctx.hierarchy ? <div className="list-tree-key"
            style={{'--list-depth': Math.min(depth, 6)} as CSSProperties}>
            {issue.hasChildren ? <button type="button" className="icon-btn list-tree-toggle"
              aria-label={t('views-list.children', {key: issue.key})} aria-expanded={!!browse}
              onClick={() => setExpanded(value => !value)}><Icon name={browse ? 'down' : 'chevron'} /></button>
              : <span className="list-tree-spacer" />}
            {value}
          </div> : action && !ctx.project.archived && ctx.project.actions.includes(action)
            ? <ListEditableCell issue={issue} column={id} allowed options={ctx.options}
                value={value} changed={changed} />
            : value}
        </td>;
      })}
      {rankControl && <td className="issue-col-rank">{rankControl}</td>}
    </tr>
    {browse && <>
      {nested.map(child => <ListTreeRow key={child.id} issue={child} ctx={ctx} depth={depth + 1}
        changed={() => refresh(value => value + 1)} />)}
      {(nested.length === 0 || children.hasMore || children.error) && <tr>
        <td className="list-nested-info" colSpan={ctx.span}>
          <Notice error={children.error} />
          {!children.loaded && !children.error && <Loading />}
          {children.loaded && nested.length === 0 && <span className="muted">{t('issues.noChildren')}</span>}
          {children.hasMore && <More busy={children.busy} more={children.more} />}
        </td>
      </tr>}
    </>}
  </>;
}

export function IssueFilters({projectId, options, params, update, clear, searchRef}: {
  projectId: string; options: ReturnType<typeof useIssueOptions>; params: URLSearchParams;
  update: (key: Filter, value: string) => void; clear?: () => void; searchRef?: Ref<HTMLInputElement>;
}) {
  const {t} = useText();
  const people = useIssueMembers(projectId);
  const value = (key: Filter) => params.get(key) ?? '';
  const fields = [
    {key: 'statusId', label: 'issues.field.status', all: 'issues.anyStatus', items: options.data?.statuses ?? []},
    {key: 'assigneeId', label: 'issues.field.assignee', all: 'issues.anyAssignee', items: [
      {id: 'unassigned', name: t('issues.unassigned')},
      ...people.items.map((person) => ({id: person.userId, name: personLabel(person, t)})),
    ]},
    {key: 'typeId', label: 'issues.field.type', all: 'issues.anyType', items: options.data?.types ?? []},
    {key: 'priorityId', label: 'issues.field.priority', all: 'issues.anyPriority', items: options.data?.priorities ?? []},
  ] as const;
  return (
    <div className="issue-filter-panel">
      <div className="issue-filters" role="group" aria-label={t('issues.filters')}>
        <label className="issue-filter-text">
          <span className="sr-only">{t('issues.filterText')}</span>
          <input type="search" ref={searchRef} value={value('q')} onChange={(event) => update('q', event.target.value)}
            placeholder={t('issues.filterText')} maxLength={254} />
        </label>
        {fields.map(({key, label, all, items}) => (
          <label key={key} className="issue-filter-select">
            <span className="sr-only">{t(label)}</span>
            <select value={value(key)} onChange={(event) => update(key, event.target.value)}>
              <option value="">{t(all)}</option>
              {value(key) && !items.some(({id}) => id === value(key)) && (
                <option value={value(key)}>{t(label)}</option>
              )}
              {items.map(({id, name}) => <option key={id} value={id}>{name}</option>)}
            </select>
          </label>
        ))}
        <label>
          <span className="sr-only">{t('issues.filterLabel')}</span>
          <input maxLength={64} value={value('label')} onChange={(event) => update('label', event.target.value)}
            placeholder={t('issues.filterLabel')} />
        </label>
        {clear && <button className="text-btn" onClick={clear} type="button">{t('issues.resetFilters')}</button>}
        {people.hasMore && <More busy={people.busy} more={people.more} />}
      </div>
      <Notice error={options.error ?? people.error} />
    </div>
  );
}

function IssueCell({detail, column, open}: {detail: IssueSummary; column: Column; open: (button: HTMLElement) => void}): ReactNode {
  const {t, dateOnly} = useText();
  switch (column) {
    case 'number':
      return <code className="issue-number">{detail.key}</code>;
    case 'title':
      return (
        <button className="issue-title-link" type="button" onClick={(event) => open(event.currentTarget)}>
          {detail.title}
        </button>
      );
    case 'status':
      return <IssueStatusPill status={detail.status} />;
    case 'type':
      return <IssueTypeBadge type={detail.type} />;
    case 'priority':
      return <IssuePriorityBadge priority={detail.priority} />;
    case 'assignee':
    case 'author': {
      const person = detail[column];
      return person ? <span className="issue-person"><Avatar name={person.name} />{person.name}</span> : t('issues.unassigned');
    }
    case 'labels':
      return detail.labels.length ? <span className="issue-tags">{detail.labels.map((value) => <span key={value}>{value}</span>)}</span> : t('issues.none');
    case 'dueDate':
      return detail.dueDate ? <time dateTime={detail.dueDate}>{dateOnly(detail.dueDate)}</time> : t('issues.none');
    default: {
      const value = detail[column];
      return value ? <RegionalTimestamp value={value} /> : t('issues.none');
    }
  }
}
