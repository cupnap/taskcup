import { useId, useRef, type CSSProperties } from 'react';
import { Link } from 'react-router-dom';
import { queryColumnLimit, type QueryColumn, type QueryExportColumn, type QueryIssue } from '@taskcup/shared';
import { useText } from '../../i18n';
import { Icon } from '../../ui/icon';
import { Notice } from '../../ui/components';
import { issuePage } from '../issues/api';
import { useIssueBrowseLink, useIssueNavigation } from '../issues/keyboard-navigation';
import { useKeyboardCommand } from '../keyboard/commands';
import { orderOf, type CustomSortNames } from './editor';
import type { QueryMetadata } from './QueryEditor';
import {useWorklogDuration, useWorklogSettings} from '../worklog/presentation';
import {searchColumnExtensions, type SearchColumnExtension} from './extensions';
import { SearchSnippet } from './SearchSnippet';
import {BulkEntry, BulkSelectAll, BulkSelectIssue, useBulkSelection, useCanBulk} from '../bulk/Selection';
import './results.css';

const sortFields: Record<QueryExportColumn | 'sprint' | 'component' | 'fixVersion' | 'affectedVersion' | 'attachments' | 'team' | 'hierarchyLevel' | 'category', string> = {
  key: 'key',
  type: 'type',
  title: 'summary',
  status: 'status',
  assignee: 'assignee',
  priority: 'priority',
  updatedAt: 'updated',
  dueDate: 'due',
  sprint: 'sprint',
  fixVersion: 'fixVersion',
  affectedVersion: 'affectedVersion',
  component: 'component',
  category: 'category',
  attachments: 'attachments',
  team: 'team',
  hierarchyLevel: 'hierarchyLevel',
  labels: 'labels',
  author: 'reporter',
  createdAt: 'created',
  resolvedAt: 'resolved',
  number: 'issueNumber',
};

const primary = [
  'key', 'type', 'title', 'status', 'assignee', 'priority', 'updatedAt', 'dueDate', 'sprint', 'component', 'fixVersion', 'affectedVersion', 'attachments',
  'team', 'hierarchyLevel', 'category',
] satisfies QueryColumn[];
const additional = ['labels', 'author', 'createdAt', 'resolvedAt', 'number'] satisfies QueryColumn[];
type ColumnOption = {id: QueryColumn; label: string; field: string; date?: 'day' | 'time'; format?: SearchColumnExtension['format']};

export function useSearchColumns(metadata: QueryMetadata | undefined, chosen: readonly QueryColumn[]) {
  const {t} = useText();
  const versionLabels = {fixVersion: t('releases.fixVersions'), affectedVersion: t('releases.affectedVersions')};
  const known: ColumnOption[] = [...primary, ...additional.filter(id => chosen.includes(id))].map(id => ({
    id,
    label: id === 'sprint' || id === 'component' || id === 'attachments' || id === 'team' || id === 'hierarchyLevel' || id === 'category' ? t(`query.${id}`) :
      id === 'fixVersion' || id === 'affectedVersion' ? versionLabels[id] : t(`issues.field.${id === 'key' ? 'number' : id}`),
    field: sortFields[id],
    date: id === 'dueDate' ? 'day' : id === 'updatedAt' || id === 'createdAt' || id === 'resolvedAt' ? 'time' : undefined,
  }));
  for (const {id, label, date, format} of searchColumnExtensions)
    known.push({id, label: t(label), field: id, date, format});
  const custom: (ColumnOption & {scope: string})[] = [];
  for (const {name, label, columnDate, columnProject} of metadata?.fields ?? []) {
    if (label && name.startsWith('cf[')) {
      const id = name as `cf[${string}]`;
      custom.push({id, label, field: id, date: columnDate, scope: columnProject ?? t('customfields.global')});
    }
  }
  const labels = new Map<string, number>();
  const scopes = new Map<string, number>();
  const labelKey = ({label}: ColumnOption) => label.toLocaleLowerCase();
  const scopeKey = (column: typeof custom[number]) => labelKey(column) + '\0' + column.scope;
  for (const column of [...known, ...custom]) {
    const key = labelKey(column);
    labels.set(key, (labels.get(key) ?? 0) + 1);
  }
  for (const column of custom) {
    const key = scopeKey(column);
    scopes.set(key, (scopes.get(key) ?? 0) + 1);
  }
  custom.sort((a, b) => a.label.localeCompare(b.label));
  return [...known, ...custom.map(column => {
    const {label, scope, id} = column;
    if (labels.get(labelKey(column)) === 1) return column;
    const suffix = scopes.get(scopeKey(column)) === 1 ? scope : scope + ' · ' + id.slice(3, 11);
    return {...column, label: label + ' · ' + suffix};
  })];
}

export function ColumnOptions({options, selected, change, error}: {
  options: ColumnOption[];
  selected: readonly QueryColumn[];
  change: (columns: QueryColumn[]) => void;
  error?: string;
}) {
  const {t} = useText();
  return (
    <div className="query-column-options" role="group" aria-label={t('query.columnsGroup')}>
      {options.map(({id, label}) => {
        const checked = selected.includes(id);
        return (
          <label key={id}>
            <input type="checkbox" checked={checked}
              disabled={checked ? selected.length === 1 : selected.length >= queryColumnLimit}
              onChange={() => change(checked ? selected.filter(value => value !== id) : [...selected, id])} />
            {label}
          </label>
        );
      })}
      <Notice error={error} />
    </div>
  );
}

export function SearchResults({items, count, columns, q, filterId, sort, sortNames, sortNamesReady, refresh}: {
  items: QueryIssue[];
  count: number;
  columns: ColumnOption[];
  q: string;
  filterId?: string;
  refresh: () => void;
  sort: (field: string) => void;
  sortNames?: CustomSortNames;
  sortNamesReady: boolean;
}) {
  const {t, date, dateOnly, locale, number} = useText();
  const canBulk = useCanBulk();
  const selection = useBulkSelection((filterId ?? '') + '\0' + q,items);
  const {data: settings} = useWorklogSettings(columns.some(column => column.format === 'duration'));
  const duration = useWorklogDuration(settings);
  const percent = new Intl.NumberFormat(locale, {style: 'percent'});
  const sortOrder = orderOf(q, sortNames);
  const hintId = useId();
  const wide = columns.length > 2;
  const linkInFirstCell = columns.every(({id}) => id !== 'title' && id !== 'key');
  const minWidth = columns.reduce((sum, {id}) => sum + (id === 'title' ? 205 : id === 'key' ? 94 : 115), canBulk ? 42 : 0);
  const issueRows = useRef<HTMLTableSectionElement>(null);
  const browseLink = useIssueBrowseLink(items);
  function selectedRow() {
    const active = document.activeElement?.closest('tr');
    return active && active.parentElement === issueRows.current ? active : undefined;
  }
  function resultLink(row?: HTMLTableRowElement) {
    return row?.querySelector<HTMLAnchorElement>('.query-hit-title') ?? row?.querySelector('a');
  }
  useIssueNavigation(items.length > 0, offset => {
    const rows = issueRows.current?.rows;
    if (!rows) return;
    const selected = selectedRow()?.sectionRowIndex ?? -1;
    const next = rows[selected < 0 ? (offset > 0 ? 0 : rows.length - 1) : selected + offset];
    resultLink(next)?.focus();
  });
  useKeyboardCommand(items.length ? {
    id: 'open-selected-issue', label: t('issues.openSelected'), keys: 'o', group: 'navigation',
    run: () => resultLink(selectedRow() ?? issueRows.current?.rows[0])?.click(),
  } : undefined);
  return (
    <>
      <BulkEntry enabled={canBulk} ids={[...selection.selected]} matching={{count,selection:{tql:q,filterId}}}
        clear={selection.clear} complete={() => {selection.clear(); refresh();}} />
      {!!items.length && <>
        {wide && <p className="query-scroll-hint" id={hintId}>{t('query.scrollResults')}</p>}
        <div className="query-results" role="region" tabIndex={0} aria-label={t('query.matches')}
          aria-describedby={wide ? hintId : undefined}>
          <table style={{'--query-results-width': wide ? minWidth + 'px' : '0px'} as CSSProperties}>
            <thead>
              <tr>
                {canBulk && <th scope="col" className="bulk-table-select">
                  <BulkSelectAll loaded={items} selected={selection.selected} change={selection.toggleLoaded} />
                </th>}
                {columns.map(({id, label, field}) => {
                  const direction = sortOrder?.field === field.toLowerCase() ? sortOrder.direction : undefined;
                  return (
                    <th key={id} scope="col" data-column={id} aria-sort={
                      direction === 'asc' ? 'ascending' : direction === 'desc' ? 'descending' : undefined
                    }>
                      <button type="button" disabled={id.startsWith('cf[') && !sortNamesReady} onClick={() => sort(field)}>
                        {label}
                        {direction && <span aria-hidden="true" data-direction={direction}><Icon name="down" /></span>}
                      </button>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody ref={issueRows}>
              {items.map(hit => (
                <tr key={hit.id} data-bulk-selected={selection.selected.has(hit.id) || undefined}>
                  {canBulk && <td className="bulk-table-select">
                    <BulkSelectIssue issue={hit} selected={selection.selected} change={selection.toggle} />
                  </td>}
                  {columns.map(({id, date: dateKind, format}, index) => {
                    const value = hit.values?.[id];
                    let text = value == null ? '—' : Array.isArray(value) ? value.join(', ') : String(value);
                    if (typeof value === 'number')
                      text = format === 'duration' ? duration(value) : format === 'percent' ? percent.format(value / 100) : number(value);
                    if (typeof value === 'string' && dateKind === 'day') text = dateOnly(value);
                    if (typeof value === 'string' && dateKind === 'time') text = date(value);
                    return (
                      <td key={id} data-column={id}>
                        {id === 'key' ? <Link dir="ltr" to={issuePage(hit.key)} className="query-key" {...browseLink}>{hit.key}</Link> :
                          id === 'title' ? (
                            <>
                              <Link className="query-hit-title" to={issuePage(hit.key)} {...browseLink}>{hit.title}</Link>
                              {hit.highlight && <SearchSnippet text={hit.highlight} />}
                            </>
                          ) : linkInFirstCell && index === 0 ? <Link to={issuePage(hit.key)} title={hit.key} {...browseLink}>{text}</Link> : text}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </>}
    </>
  );
}
