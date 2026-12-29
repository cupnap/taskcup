import {PluginSlots} from '../plugin-host/PluginSlots';
import {usePageTitle} from '../admin-settings/presentation';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { idSchema, maxDashboardWidgets, queryFilterShareSchema, systemDashboardId, type Dashboard, type DashboardCreate, type DashboardUpdate, type DashboardWidget } from '@taskcup/shared';
import { command } from '../../client';
import {useDemoMode} from '../demo/Demo';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Loading, Notice } from '../../ui/components';
import { usePages, useResource, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { IssueDialog, More } from '../issues/common';
import { HeaderContextSlot } from '../workspace/header-context';
import { CopyDashboard, DashboardSettings, NewDashboard, shareLabel, WidgetEditor } from './Editor';
import { DashboardGrid, widgetsByColumn } from './DashboardGrid';
import { DashboardMenu, widgetHandleId, type Placement } from './DashboardTools';
import { EditAudience, editRequest, type EditIntent } from './EditAudience';
import { WidgetCatalog } from './WidgetCatalog';
import { dashboardDetail, dashboardFavoritesPath, dashboardPath, dashboardSystemPath, setDashboardFavorite, updateDashboard, updateDashboardDefault, useDashboardData, useDashboardDefault } from './api';
import {VisitedStar} from '../views/NavigationStar';
import {AnalyticsExport} from '../export/AnalyticsExport';

function displayDashboardName(dashboard: Dashboard, t: ReturnType<typeof useText>['t']) {
  return dashboard.system && dashboard.name === 'System dashboard' ? t('dashboard.system') : dashboard.name;
}

function moveWidget(widgets: DashboardWidget[], id: string, place: Placement) {
  const widget = widgets.find(item => item.id === id);
  if (!widget || place.before === id) return widgets;
  const remaining = widgets.filter(item => item.id !== id);
  const index = place.before ? remaining.findIndex(item => item.id === place.before && item.column === place.column) : -1;
  remaining.splice(index === -1 ? remaining.length : index, 0, { ...widget, column: place.column });
  return remaining;
}

function DeleteDashboard({ dashboard, close, removed }: { dashboard: Dashboard; close: () => void; removed: () => void }) {
  const { t } = useText();
  const task = useTask();
  return (
    <IssueDialog title={t('dashboard.delete')} close={close}>
      <div className="stack dashboard-dialog-form">
        <p>{t('dashboard.deletePrompt', { name: dashboard.name })}</p>
        <Notice error={task.error} />
        <div className="dashboard-dialog-actions">
          <button className="btn" type="button" onClick={close}>{t('workspace.cancel')}</button>
          <button className="btn dashboard-delete" type="button" disabled={task.busy} onClick={() => {
            void task.run(async () => {
              await command(dashboardDetail(dashboard.id), 'DELETE');
              removed();
            });
          }}>{t('dashboard.delete')}</button>
        </div>
      </div>
    </IssueDialog>
  );
}

function dashboardDraftChanges(base:Dashboard,draft:DashboardCreate,t:ReturnType<typeof useText>['t']) {
  const patch: Partial<Omit<DashboardUpdate, 'version'>> = {};
  if (draft.name !== displayDashboardName(base, t)) patch.name = draft.name;
  if (JSON.stringify(draft.share) !== JSON.stringify(base.share)) patch.share = draft.share;
  if (draft.columns !== base.columns) patch.columns = draft.columns;
  if (JSON.stringify(draft.widgets) !== JSON.stringify(base.widgets)) patch.widgets = draft.widgets;
  return patch;
}

function DashboardView({
  dashboard, label, canEdit, canEditShared, canCopy, startWith, copied, isDefault, toggleDefault, toggleFavorite, busy, refresh, remove, picker, create, copy,
}: {
  dashboard: Dashboard; label: string; canEdit: boolean; canEditShared: boolean; canCopy: boolean;
  startWith?: EditIntent; copied: (id: string, intent: EditIntent) => void; isDefault: boolean; busy: boolean;
  toggleDefault?: () => void; toggleFavorite?: () => void; refresh: (updated?: Dashboard) => void; remove: () => void;
  picker?: ReactNode; create?: () => void; copy?: () => void;
}) {
  const demo = useDemoMode();
  const { number, t } = useText();
  const task = useTask();
  const {results, retry} = useDashboardData(dashboard, refresh);
  const initialDraft = () => ({ name: label, share: dashboard.share, columns: dashboard.columns, widgets: dashboard.widgets });
  const [draft, setDraft] = useState<DashboardCreate | undefined>(() => canEdit && startWith ? initialDraft() : undefined);
  const draftBase = useRef(dashboard);
  const [choosing, setChoosing] = useState(canEdit && startWith === 'add');
  const [asking, setAsking] = useState<EditIntent>();
  const [editor, setEditor] = useState<{widget: DashboardWidget; isNew: boolean}>();
  const addButton = useRef<HTMLButtonElement>(null);
  const [moveStatus, setMoveStatus] = useState('');
  const [deleting, setDeleting] = useState(false);
  const saveForm = useId();
  const current = draft ?? dashboard;

  function startEdit(intent: EditIntent) {
    draftBase.current = dashboard;
    setMoveStatus('');
    setDraft(initialDraft());
    setChoosing(intent === 'add');
  }
  function requestEdit(intent: EditIntent) {
    if (canEdit) startEdit(intent);
    else setAsking(intent);
  }
  function returnToAdding() {
    requestAnimationFrame(() => addButton.current?.focus());
  }
  function patchDraft(patch: Partial<DashboardCreate>) {
    setDraft(before => before ? { ...before, ...patch } : before);
  }
  function stopEdit() {
    setDraft(undefined);
    setMoveStatus('');
  }
  function save() {
    if (!draft) return;
    const base = draftBase.current;
    const patch=dashboardDraftChanges(base,draft,t);
    if (!Object.keys(patch).length) return stopEdit();
    void task.run(async () => {
      const updated = await updateDashboard(dashboard.id, { ...patch, version: base.version }, dashboard.system);
      stopEdit();
      refresh(updated);
    });
  }
  function addWidget(widget: DashboardWidget) {
    if (!draft) return;
    patchDraft({widgets: [...draft.widgets, widget]});
    setChoosing(false);
    setMoveStatus(t('dashboard.widgetAdded', {name: t(`dashboard.${widget.kind}`)}));
    requestAnimationFrame(() => {
      const handle = document.getElementById(widgetHandleId(widget.id));
      handle?.focus({preventScroll: true});
      handle?.closest('.dashboard-widget-placement')?.scrollIntoView({block: 'center'});
    });
  }
  function move(id: string, place: Placement) {
    if (!draft) return;
    const widgets = moveWidget(draft.widgets, id, place);
    if (widgets === draft.widgets) return;
    const inColumn = widgets.filter(widget => widget.column === place.column);
    const index = inColumn.findIndex(widget => widget.id === id);
    const moved = inColumn[index];
    if (!moved) return;
    patchDraft({widgets});
    setMoveStatus(t('dashboard.moved', {
      name: t(`dashboard.${moved.kind}`), column: number(place.column + 1), position: number(index + 1),
    }));
  }
  const columnWidgets = widgetsByColumn(current);
  const newColumn = columnWidgets.reduce((best, widgets, index) => widgets.length < columnWidgets[best]!.length ? index : best, 0);
  const editable = canEdit || canCopy;
  const full = current.widgets.length >= maxDashboardWidgets;
  const showGrid = !!draft || current.widgets.length > 0;
  return (
    <>
      <header className="dashboard-top">
        {(picker || create) && <div className="dashboard-top-row">
          {picker}
          {create && <button className="btn" type="button" onClick={create}><Icon name="plus" />{t('dashboard.new')}</button>}
        </div>}
        <div className="dashboard-heading">
          <div className="dashboard-title">
            <div className="dashboard-title-line">
              <h1>{label}</h1>
              <VisitedStar kind="dashboard" id={dashboard.id} />
              {isDefault && <span className="dashboard-default" role="img" title={t('dashboard.default')} aria-label={t('dashboard.default')}><Icon name="bookmark" /></span>}
            </div>
            <span className="dashboard-share"><Icon name={dashboard.share.kind === 'private' ? 'lock' : dashboard.share.kind === 'all' ? 'globe' : 'users'} />
              {t(shareLabel(dashboard.share.kind))}
            </span>
          </div>
          <div className="dashboard-toolbar">
            {draft ? (
              <>
                <button className="btn" type="button" disabled={task.busy} onClick={stopEdit}>{t('workspace.cancel')}</button>
                <button key="save-dashboard" className="btn primary" type="submit" form={saveForm}
                  disabled={task.busy || !draft.name.trim() || !queryFilterShareSchema.safeParse(draft.share).success}>
                  {t('workspace.save')}
                </button>
              </>
            ) : (
              <>
                {editable && <>
                  <button key="add-widget" className="btn primary" type="button" disabled={full} onClick={() => requestEdit('add')}>
                    <Icon name="plus" />{t('dashboard.addWidget')}
                  </button>
                  <button key="edit-dashboard" className="btn" type="button" onClick={() => requestEdit('edit')}>
                    <Icon name="edit" />{t('dashboard.edit')}
                  </button>
                </>}
                {!demo && <AnalyticsExport path={dashboardDetail(dashboard.id) + '/export'} dashboard />}
                {toggleFavorite && <button className="btn dashboard-favorite" type="button" disabled={busy}
                  aria-label={t(dashboard.favorite ? 'dashboard.unfavorite' : 'dashboard.favorite')}
                  title={t(dashboard.favorite ? 'dashboard.unfavorite' : 'dashboard.favorite')}
                  aria-pressed={dashboard.favorite} onClick={toggleFavorite}>
                  <span aria-hidden="true" />
                </button>}
                {copy && <DashboardMenu isDefault={isDefault} disabled={busy} onDefault={toggleDefault} onCopy={copy}
                  onDelete={canEdit && !dashboard.system ? () => setDeleting(true) : undefined} />}
              </>
            )}
          </div>
        </div>
      </header>
      {draft && (
        <form className="dashboard-edit" id={saveForm} onSubmit={event => {
          event.preventDefault();
          save();
        }}>
          <DashboardSettings draft={draft} set={patchDraft} system={dashboard.system} />
          <div className="dashboard-edit-actions">
            <button className="btn" type="button" ref={addButton} disabled={full} onClick={() => setChoosing(true)}>
              <Icon name="plus" />{t('dashboard.addWidget')}
            </button>
            {task.error === 'CONFLICT' && <button className="btn" type="button" onClick={() => {
              stopEdit();
              refresh();
            }}>{t('dashboard.reload')}</button>}
          </div>
          <Notice error={task.error} />
        </form>
      )}
      {!draft && !current.widgets.length && (
        <div className="dashboard-empty">
          <Icon name="grid" />
          <h2>{t('dashboard.noWidgets')}</h2>
        </div>
      )}
      <span role="status" className="sr-only">{moveStatus}</span>
      {showGrid && <DashboardGrid dashboard={dashboard} layout={current} editing={!!draft} results={results} retry={retry}
        move={move} edit={widget => setEditor({widget, isNew: false})}
        remove={id => patchDraft({widgets: current.widgets.filter(widget => widget.id !== id)})} />}
      {choosing && draft && <WidgetCatalog column={newColumn} dashboardId={dashboard.id} add={addWidget}
        configure={widget => {
          setChoosing(false);
          setEditor({widget, isNew: true});
        }}
        close={() => {
          setChoosing(false);
          returnToAdding();
        }} />}
      {editor && draft && <WidgetEditor initial={editor.widget} isNew={editor.isNew}
        close={() => {
          setEditor(undefined);
          if (editor.isNew) returnToAdding();
        }}
        save={widget => {
          if (editor.isNew) addWidget(widget);
          else patchDraft({widgets: draft.widgets.map(item => item.id === widget.id ? widget : item)});
          setEditor(undefined);
        }} />}
      {asking && <EditAudience dashboard={dashboard} label={label} close={() => setAsking(undefined)}
        copied={id => copied(id, asking)}
        everyone={canEditShared ? () => {
          startEdit(asking);
          setAsking(undefined);
        } : undefined} />}
      {deleting && <DeleteDashboard dashboard={dashboard} close={() => setDeleting(false)} removed={remove} />}
    </>
  );
}
export function Dashboards({administration = false}: {administration?: boolean}) {
  const { t } = useText();
  const { user } = useSession();
  const navigate = useNavigate();
  const location = useLocation();
  const { dashboardId } = useParams();
  const demo = useDemoMode();
  const [listVersion, setListVersion] = useState(0);
  const [creating, setCreating] = useState(false);
  const [copying, setCopying] = useState(false);
  const [optimistic, setOptimistic] = useState<Dashboard>();
  const task = useTask();
  const allowed = user?.actions?.includes(administration ? 'dashboard.system.manage' : 'dashboard.view') ?? false;
  const manage = !demo && !administration && (user?.actions?.includes('dashboard.manage') ?? false);
  const list = usePages<Dashboard>(!demo && allowed && !administration ? dashboardPath : null, listVersion);
  const favorites = usePages<Dashboard>(!demo && allowed && !administration ? dashboardFavoritesPath : null, listVersion);
  const preferred = useDashboardDefault(allowed && !administration);
  const fallback = preferred.data?.id ?? (preferred.data || preferred.error ? systemDashboardId : undefined);
  const selection = administration ? systemDashboardId : dashboardId ?? fallback;
  const parsed = idSchema.safeParse(selection);
  const detail = useResource<Dashboard>(allowed && parsed.success ? administration ? dashboardSystemPath : dashboardDetail(parsed.data) : null);
  const dashboard = optimistic && optimistic.id === selection && !detail.error && (!detail.data || optimistic.version > detail.data.version)
    ? optimistic : detail.data;
  const canEdit = !!dashboard && (administration || (manage && dashboard.ownerId === user?.id));
  const canEditShared = !!dashboard?.system && manage && (user?.actions?.includes('dashboard.system.manage') ?? false);
  const startWith = editRequest(location.state);
  const opened = !!startWith && dashboard?.id === dashboardId;
  useEffect(() => {
    if (opened) void navigate(location.pathname, {replace: true, state: null});
  }, [location.pathname, navigate, opened]);
  const displayName = (item: Dashboard) => displayDashboardName(item, t);
  usePageTitle(allowed ? (!detail.error && dashboard && displayName(dashboard)) || t('dashboard.title') : undefined);

  if (!allowed) return <Notice error="FORBIDDEN" />;
  const favoriteIds = new Set(favorites.items.map(item => item.id));
  const system = dashboard?.system ? dashboard : list.items.find(item => item.system);
  const allItems = list.items.filter(item => !item.system && !favoriteIds.has(item.id));
  const hasSelection = selection === systemDashboardId || list.items.some(item => item.id === selection) || favoriteIds.has(selection ?? '');
  const option = (item: Dashboard) => <option key={item.id} value={item.id}>{displayName(item.id === dashboard?.id ? dashboard : item)}</option>;
  const chooseDashboard = (
    <div className="dashboard-switcher">
      <Icon name="grid" />
      <select aria-label={t('dashboard.picker')} value={selection ?? ''}
        onChange={event => {
          setOptimistic(undefined);
          void navigate(dashboardDetail(event.target.value));
        }}>
        {!selection && <option value="">{t('dashboard.picker')}</option>}
        {!favoriteIds.has(systemDashboardId) && <option value={systemDashboardId}>
          {system ? displayName(system) : t('dashboard.system')}
        </option>}
        {selection && !hasSelection && (
          <option value={selection}>{dashboard ? displayName(dashboard) : t('dashboard.picker')}</option>
        )}
        {favorites.items.length > 0 && <optgroup label={t('dashboard.favorites')}>{favorites.items.map(option)}</optgroup>}
        {allItems.length > 0 && <optgroup label={t('dashboard.all')}>{allItems.map(option)}</optgroup>}
      </select>
      {list.hasMore && <More busy={list.busy} more={list.more} />}
      {favorites.hasMore && <button type="button" className="btn" disabled={favorites.busy} onClick={favorites.more}>{t('dashboard.moreFavorites')}</button>}
    </div>
  );
  function refresh(updated?: Dashboard) {
    // Metadata may have become private during a live refresh.
    setOptimistic(updated);
    detail.refresh();
    setListVersion(value => value + 1);
    preferred.refresh();
  }
  return (
    <section className="dashboard-page">
      {!administration && <HeaderContextSlot>
        <nav className="project-crumbs" aria-label={t('workspace.breadcrumbs')}>
          {dashboard ? (
            <>
              <Link to={dashboardPath}>{t('dashboard.title')}</Link>
              <Icon name="chevron" />
              <b className="crumb-project" aria-current="page">{displayName(dashboard)}</b>
            </>
          ) : <b className="crumb-project" aria-current="page">{t('dashboard.title')}</b>}
        </nav>
      </HeaderContextSlot>}
      <Notice error={task.error ?? list.error ?? favorites.error ?? preferred.error} />
      {dashboard ? (
        <DashboardView key={dashboard.id} dashboard={dashboard} label={displayName(dashboard)} canEdit={canEdit}
          canEditShared={canEditShared} canCopy={manage} startWith={startWith}
          copied={(id, intent) => {
            refresh();
            void navigate(dashboardDetail(id), {state: {dashboardEdit: intent}});
          }}
          picker={demo || administration ? undefined : chooseDashboard} create={manage ? () => setCreating(true) : undefined}
          isDefault={preferred.data?.id === dashboard.id} busy={task.busy} refresh={refresh}
          copy={manage ? () => setCopying(true) : undefined}
          toggleFavorite={manage ? () => {
            void task.run(async () => {
              await setDashboardFavorite(dashboard.id, !dashboard.favorite);
              refresh();
            });
          } : undefined}
          toggleDefault={manage ? () => {
            void task.run(async () => {
              await updateDashboardDefault(preferred.data?.id === dashboard.id ? null : dashboard.id);
              preferred.refresh();
            });
          } : undefined} remove={() => {
            setOptimistic(undefined);
            refresh();
            void navigate(dashboardPath, { replace: true });
          }} />
      ) : (
        <>
          <div className="dashboard-heading">
            <h1>{t(administration ? 'dashboard.system' : 'dashboard.title')}</h1>
            {manage && <button className="btn primary" type="button" onClick={() => setCreating(true)}><Icon name="plus" />{t('dashboard.new')}</button>}
          </div>
          {list.items.length > 0 && chooseDashboard}
          <Notice error={detail.error ?? (selection && !parsed.success ? 'NOT_FOUND' : undefined)} />
          {!detail.error && ((!selection && (!list.loaded && !list.error || !preferred.data && !preferred.error)) || parsed.success) && <Loading />}
          {list.loaded && preferred.data && !selection && <div className="dashboard-empty"><Icon name="grid" /><h2>{t('dashboard.empty')}</h2>{manage && <p>{t('dashboard.emptyHint')}</p>}</div>}
        </>
      )}
      {!demo && !administration && <PluginSlots slot="dashboard.widget"/>}
      {creating && <NewDashboard close={() => setCreating(false)} created={id => {
        setCreating(false);
        refresh();
        void navigate(dashboardDetail(id));
      }} />}
      {copying && dashboard && <CopyDashboard dashboard={dashboard} label={displayName(dashboard)} close={() => setCopying(false)} created={id => {
        setCopying(false);
        refresh();
        void navigate(dashboardDetail(id));
      }} />}
    </section>
  );
}
