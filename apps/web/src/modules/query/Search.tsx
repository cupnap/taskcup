import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  defaultQueryColumns, idSchema, isTqlReason, queryColumnsParam, querySystemFilterIdSchema, tqlMessage,
  type Project, type QueryColumn, type QuerySavedFilter,
} from '@taskcup/shared';
import type {RequestError} from '../../client';
import {useDemoMode} from '../demo/Demo';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { useProjectEvents } from '../../realtime';
import { usePages, useResource } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { Title, Loading, Notice } from '../../ui/components';
import {AiSearchLink} from '../ai/Search';
import {AiTqlAssistant} from '../ai/TqlAssistant';
import { IssueFilters } from '../issues/List';
import { useIssueOptions } from '../issues/api';
import { More } from '../issues/common';
import { useKeyboardCommand } from '../keyboard/commands';
import { HeaderContextSlot } from '../workspace/header-context';
import {useNavigationVisit} from '../views/navigation-state';
import { BasicCriteria } from './BasicCriteria';
import { ExportLink } from './ExportLink';
import { FilterOwnership } from './FilterOwnership';
import { FilterFlags, FilterForm, FilterLibrary, filterPath } from './Filters';
import { QueryHistory, useQueryHistory } from './History';
import { QueryEditor, type QueryMetadata, type QueryProblem } from './QueryEditor';
import { hasCustomOrder, orderClause, reformatOrder, reorderTql, simpleTql, withOrderClause, type CustomSortNames } from './editor';
import { ColumnOptions, SearchResults, useSearchColumns } from './SearchResults';
import { systemFilterLabels } from './SystemFilters';
import { useQueryPage } from './useQueryPage';

const sortMetadataPath = (q: string) => '/query/suggestions?' + new URLSearchParams({q});
type SortMetadata = {columnSortNames: CustomSortNames};

function queryProblem(error: RequestError | undefined, {locale, lookup, errorText}: ReturnType<typeof useText>): QueryProblem | undefined {
  if (error?.code !== 'TQL_INVALID') return undefined;
  const detail = error.details as (Partial<QueryProblem> & {reason?: unknown; value?: string}) | undefined;
  return {
    message: isTqlReason(detail?.reason)
      ? lookup('query.diagnostic.' + detail.reason, {value: detail.value ?? ''}) ?? tqlMessage(detail.reason, locale, detail.value)
      : errorText(error.code),
    line: detail?.line,
    column: detail?.column,
    offset: detail?.offset,
  };
}

function LiveProject({ id, refresh }: { id: string; refresh: () => void }) {
  const pending = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => {
    clearTimeout(pending.current);
    pending.current = undefined;
  }, [id]);
  useProjectEvents(
    id,
    (event) => {
      if (event.type.startsWith('issue.') || event.type.startsWith('issue-extras.') || event.type === 'workflow.published' ||
        event.type === 'customfields.values.changed' || event.type === 'customfields.values.backfilled' || event.type === 'sprint.changed' ||
        event.type === 'releases.changed' || event.type === 'releases.assignments.changed' ||
        event.type === 'components.changed' || event.type === 'categories.changed' || event.type === 'goals.changed' ||
        event.type === 'policies.classification.changed' || event.type === 'permissions.changed') {
        if (pending.current !== undefined) return;
        pending.current = setTimeout(() => {
          pending.current = undefined;
          refresh();
        }, 50);
      }
    },
    refresh,
  );
  return null;
}
export function SavedSearch() {
  const { filterId } = useParams();
  const id = idSchema.safeParse(filterId);
  const saved = useResource<QuerySavedFilter>(id.success ? filterPath(id.data) + '?access=true' : null);
  useNavigationVisit('filter', saved.data?.id);
  if (!id.success || saved.error) return <Notice error={saved.error ?? 'NOT_FOUND'} />;
  if (!saved.data) return <Loading />;
  return <Search key={saved.data.id} filter={saved.data} refreshFilter={saved.refresh} />;
}

export function Search({
  filter,
  refreshFilter = () => {},
}: {
  filter?: QuerySavedFilter;
  refreshFilter?: () => void;
}) {
  const text = useText();
  const demo = useDemoMode();
  const {t, number} = text;
  const { user } = useSession();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const running = params.get('q') ?? filter?.q ?? '';
  const system = querySystemFilterIdSchema.safeParse(params.get('system'));
  const basic = params.get('mode') === 'simple';
  const [draft, setDraft] = useState(running);
  useEffect(() => {
    setDraft(running);
  }, [running]);
  const [dialog, setDialog] = useState<'filters' | 'save' | 'history' | 'transfer'>();
  const editable = !!filter && (filter.canEdit ?? filter.ownerId === user?.id);
  const [editorFocus, setEditorFocus] = useState(0);
  const simpleSearch = useRef<HTMLDivElement>(null);
  useKeyboardCommand({
    id: 'focus-issue-search', label: t('issues.focusSearch'), keys: 'f', group: 'navigation',
    run: () => {
      if (basic) simpleSearch.current?.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
      else setEditorFocus(value => value + 1);
    },
  });
  const historyTrigger = useRef<HTMLButtonElement>(null);
  const restoreHistoryFocus = useRef(false);
  useEffect(() => {
    if (!dialog && restoreHistoryFocus.current) {
      restoreHistoryFocus.current = false;
      historyTrigger.current?.focus();
    }
  }, [dialog]);
  const pendingHistory = useRef<{query: string; userId: string} | undefined>(undefined);
  const historyUser = user?.anonymous ? undefined : user?.id;
  const {entries, record, clear: clearHistory} = useQueryHistory(historyUser);
  const [columnsOpen, setColumnsOpen] = useState(false);
  const columnsParam = params.get('columns');
  const savedColumns = filter?.columns;
  const storedColumns = useMemo(() => {
    const parsed = queryColumnsParam.safeParse(columnsParam);
    return parsed.success ? parsed.data : savedColumns ?? defaultQueryColumns;
  }, [columnsParam, savedColumns]);
  const [configured, setConfigured] = useState(storedColumns);
  useEffect(() => setConfigured(storedColumns), [storedColumns]);
  const metadata = useResource<QueryMetadata>('/query/suggestions');
  const options = useSearchColumns(metadata.data, configured);
  const available = configured.flatMap(id => options.find(column => column.id === id) ?? []);
  const columns = available.length ? available : options.filter(({id}) => defaultQueryColumns.includes(id));
  const columnIds = columns.map(({id}) => id);
  const serializedColumns = columnIds.join(',');
  const hasCustomColumns = configured.some(id => id.startsWith('cf['));
  const columnsReady = !hasCustomColumns || !!(metadata.data || metadata.error);
  const advanced = params.get('advanced');
  const restored = advanced ?? running;
  const customOrder = hasCustomOrder(running);
  const customRestoredOrder = basic && hasCustomOrder(restored);
  const conditions = withOrderClause(running, '');
  const restoredConditions = withOrderClause(restored, '');
  const sameScope = restoredConditions === conditions;
  const scoped = useResource<SortMetadata>(
    hasCustomColumns || customOrder || (customRestoredOrder && sameScope) ? sortMetadataPath(conditions) : null,
  );
  const advancedScope = useResource<SortMetadata>(
    customRestoredOrder && !sameScope ? sortMetadataPath(restoredConditions) : null,
  );
  const sortNames = scoped.data?.columnSortNames;
  const sortNamesReady = !!(scoped.data || scoped.error);
  const restoredScope = sameScope ? scoped : advancedScope;
  const hits = useQueryPage(running, serializedColumns, columnsReady, filter?.id, query => {
    const pending = pendingHistory.current;
    if (pending?.userId !== historyUser || pending?.query !== query) return;
    pendingHistory.current = undefined;
    record(query);
  });
  function setColumns(value: QueryColumn[]) {
    setConfigured(value);
    const next = new URLSearchParams(params);
    next.set('columns', value.join(','));
    setParams(next, {replace: true});
  }
  function sort(field: string) {
    const next = new URLSearchParams(params);
    const sorted = reorderTql(running, field, sortNames);
    next.set('q', sorted);
    if (basic && advanced !== null) {
      next.set('advanced', withOrderClause(advanced, reformatOrder(orderClause(sorted), undefined, sortNames)));
    }
    setParams(next);
  }
  const selection = params.get('project') ?? '';
  const simple = new URLSearchParams(params.get('simple') ?? '');
  const projects = usePages<Project>('/projects');
  const byId = idSchema.safeParse(selection);
  const project = useResource<Project>(
    byId.success && !projects.items.some((p) => p.id === selection) ? '/projects/' + selection : null,
  );
  const selected = projects.items.find((p) => p.id === selection) ?? project.data;
  const filterOptions = useIssueOptions(selected?.id);
  function switchMode(toSimple: boolean) {
    const next = new URLSearchParams(params);
    if (toSimple) {
      next.set('mode', 'simple');
      next.delete('system');
      next.set('advanced', draft);
      const order = reformatOrder(orderClause(running), undefined, sortNames);
      next.set('q', simpleTql(selected?.key ?? selection, simple, order));
    } else {
      next.delete('mode');
      const names = restoredScope.data?.columnSortNames;
      next.set('q', reformatOrder(restored, names));
      next.delete('advanced');
    }
    setParams(next);
  }
  function setSimple(fields: URLSearchParams, p: Project | null | undefined = selected) {
    const next = new URLSearchParams(params);
    next.delete('advanced');
    next.delete('system');
    next.set('simple', fields.toString());
    next.set('mode', 'simple');
    if (p) next.set('project', p.id);
    else next.delete('project');
    const order = reformatOrder(orderClause(running), undefined, sortNames);
    next.set('q', simpleTql(p?.key ?? '', fields, order));
    setParams(next, { replace: true });
  }
  function applyAiQuery(query: string) {
    if (basic) {
      const next = new URLSearchParams(params);
      next.delete('mode');
      next.delete('advanced');
      setParams(next, {replace: true});
    }
    setDraft(query);
    setEditorFocus(value => value + 1);
  }
  function updateSimple(key: string, value: string) {
    const next = new URLSearchParams(simple);
    if (value) next.set(key, value);
    else next.delete(key);
    setSimple(next);
  }
  const clearSimple = simple.size ? () => setSimple(new URLSearchParams()) : undefined;
  function run() {
    if (historyUser) pendingHistory.current = {query: draft, userId: historyUser};
    if (draft === running) hits.refresh();
    else {
      const next = new URLSearchParams(params);
      next.set('q', draft);
      next.delete('system');
      setParams(next);
    }
  }
  const error = hits.error;
  const problem = draft === running ? queryProblem(error, text) : undefined;
  const ids = new Set(projects.items.map((p) => p.id));
  for (const item of hits.data?.items ?? []) ids.add(item.projectId);
  if (selected) ids.add(selected.id);
  const tools = (
    <div className="query-tools">
      {!basic && (
        <button className="btn primary" type="button" onClick={run}>
          <i className="issue-magnify" aria-hidden="true" />
          {t('query.run')}
        </button>
      )}
      {!demo && <AiTqlAssistant apply={applyAiQuery} />}
      {!demo && !user?.anonymous && <button className="btn" onClick={() => setDialog('save')}>
        <Icon name="bookmark" />
        {t(editable ? 'query.edit' : 'query.save')}
      </button>}
      {!basic && historyUser && (
        <button ref={historyTrigger} type="button" className="btn" aria-haspopup="dialog" onClick={() => setDialog('history')}>
          <Icon name="audit" />{t('query.history')}
        </button>
      )}
      {!basic && <kbd>{t('query.runHint')}</kbd>}
    </div>
  );
  return (
    <section className="query-page">
      <HeaderContextSlot>
        <nav className="project-crumbs" aria-label={t('workspace.breadcrumbs')}>
          <Icon name="layers" />
          <span>{t('workspace.workspace')}</span>
          <Icon name="chevron" />
          <b>{t('query.title')}</b>
        </nav>
      </HeaderContextSlot>
      <Title title={filter?.name ?? t(system.success ? systemFilterLabels[system.data] : 'query.title')}>
        {!demo && <AiSearchLink />}
        {filter?.canTransfer && <button type="button" className="btn" onClick={() => setDialog('transfer')}>
          {t('query.transfer')}
        </button>}
        {!demo && <button className="btn" onClick={() => setDialog('filters')}>
          <Icon name="bookmark" />
          {t('query.library')}
        </button>}
      </Title>
      {filter && !user?.anonymous && <FilterFlags filter={filter} refresh={refreshFilter} />}
      <div className="query-panel">
        <div className="query-mode" role="group" aria-label={t('query.mode')}>
          <button
            type="button"
            aria-pressed={basic}
            disabled={!basic && customOrder && !sortNamesReady}
            onClick={() => {
              if (!basic) switchMode(true);
            }}
          >
            {t('query.simple')}
          </button>
          <button
            type="button"
            aria-pressed={!basic}
            disabled={customRestoredOrder && !restoredScope.data && !restoredScope.error}
            onClick={() => {
              if (basic) switchMode(false);
            }}
          >
            {t('query.language')}
          </button>
        </div>
        {basic ? (
          <div className="query-simple" ref={simpleSearch}>
            <label className="query-project">
              <span>{t('issues.field.project')}</span>
              <select
                aria-label={t('issues.field.project')}
                value={selection}
                onChange={(e) => {
                  const next = new URLSearchParams(simple);
                  for (const key of ['assigneeId', 'statusId', 'typeId', 'priorityId']) next.delete(key);
                  const p = projects.items.find((i) => i.id === e.target.value);
                  setSimple(next, p ?? null);
                }}
              >
                <option value="">{t('query.all')}</option>
                {(selected && !projects.items.some((p) => p.id === selected.id)
                  ? [selected, ...projects.items]
                  : projects.items
                ).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            {projects.hasMore && <More busy={projects.busy} more={projects.more} />}
            <Notice error={projects.error ?? project.error} />
            {selected ? <IssueFilters
              projectId={selected.id}
              options={filterOptions}
              params={simple}
              update={updateSimple}
              clear={clearSimple}
            /> : <BasicCriteria params={simple} update={updateSimple} clear={clearSimple} />}
          </div>
        ) : (
          <QueryEditor value={draft} change={setDraft} run={run} problem={problem} actions={tools}
            metadata={metadata} focusRequest={editorFocus} />
        )}
        {basic && tools}
      </div>
      {error && (!problem || basic) && <Notice error={error.code} />}
      {(hits.data || !error) && <div className="query-results-head">
        <h2>
          {t('query.matches')} {hits.data && <span>{number(hits.data.count)}</span>}
        </h2>
        <div className="query-results-actions">
          <button type="button" className="btn" aria-expanded={columnsOpen} onClick={() => setColumnsOpen(open => !open)}>
            <Icon name="grid" />{t('issues.columns')}
          </button>
          {!demo && <ExportLink q={running} columns={serializedColumns} filter={filter} enableSpreadsheet ready={!!hits.data} />}
        </div>
      </div>}
      {columnsOpen && <ColumnOptions options={options} selected={columnIds} change={setColumns} error={metadata.error} />}
      {!hits.data && !error && <Loading />}
      <SearchResults items={hits.data?.items ?? []} count={hits.data?.count ?? 0} columns={columns} q={running}
        filterId={filter?.id} sort={sort} sortNames={sortNames} sortNamesReady={sortNamesReady} refresh={hits.refresh} />
      {hits.data && !hits.data.items.length && (
        <div className="empty">
          <h3>{t('query.empty')}</h3>
          <p>{t('query.emptyHelp')}</p>
        </div>
      )}
      {hits.data?.nextCursor && <More busy={!!hits.busy} more={hits.more} />}
      {[...ids].map((id) => (
        <LiveProject key={id} id={id} refresh={hits.refresh} />
      ))}
      {dialog === 'filters' && <FilterLibrary close={() => setDialog(undefined)} />}
      {dialog === 'history' && (
        <QueryHistory entries={entries} clear={clearHistory} close={() => {
          restoreHistoryFocus.current = true;
          setDialog(undefined);
        }}
          choose={query => {
            setDraft(query);
            setDialog(undefined);
            setEditorFocus(value => value + 1);
          }} />
      )}
      {dialog === 'transfer' && filter && (
        <FilterOwnership filter={filter} close={() => setDialog(undefined)} transferred={() => {
          setDialog(undefined);
          void navigate('/search');
        }} />
      )}
      {dialog === 'save' && (
        <FilterForm
          q={basic ? running : draft}
          columns={columnIds}
          filter={editable ? filter : undefined}
          close={() => setDialog(undefined)}
          saved={refreshFilter}
        />
      )}
    </section>
  );
}
