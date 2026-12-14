import { useEffect, useEffectEvent, useRef, useState } from 'react';
import {
  dashboardCopySchema, dashboardCreateSchema, dashboardDefaultSchema, dashboardFavoriteSchema, dashboardParallelGadgets, dashboardRefreshSeconds,
  dashboardSystemUpdateSchema, dashboardUpdateSchema,
  type Dashboard, type DashboardCreate, type DashboardFavoriteCount, type DashboardUpdate, type DashboardWidgetData,
} from '@taskcup/shared';
import { get, RequestError, send } from '../../client';
import { subscribeProject } from '../../realtime';
import { codeOf, useResource } from '../../ui/hooks';
import { favoriteCountJobs, type DashboardGadgetView } from './favorite-count-jobs';

export type { DashboardGadgetView } from './favorite-count-jobs';

export const dashboardPath = '/dashboards';
export const dashboardDetail = (id: string) => dashboardPath + '/' + encodeURIComponent(id);
export const dashboardWidgetPath = (dashboardId: string, widgetId: string) => dashboardDetail(dashboardId) + '/widgets/' + encodeURIComponent(widgetId);
const favoriteCountPath = (dashboardId: string, widgetId: string, filterId: string) =>
  dashboardWidgetPath(dashboardId, widgetId) + '/filters/' + encodeURIComponent(filterId) + '/count';
export const dashboardDefaultPath = dashboardPath + '/default';
export const dashboardSystemPath = dashboardPath + '/system';
export const dashboardFavoritesPath = dashboardPath + '/favorites';
export const dashboardAdministrationPath = '/admin/dashboards/system';

export const createDashboard = (body: DashboardCreate) =>
  send<Dashboard>(dashboardPath, 'POST', dashboardCreateSchema, body);
export const updateDashboard = (id: string, body: DashboardUpdate, system = false) => system
  ? send<Dashboard>(dashboardSystemPath, 'PATCH', dashboardSystemUpdateSchema, body)
  : send<Dashboard>(dashboardDetail(id), 'PATCH', dashboardUpdateSchema, body);
export const copyDashboard = (id: string, body: Pick<DashboardCreate, 'name'> & Partial<Pick<DashboardCreate, 'share'>>) =>
  send<Dashboard>(dashboardDetail(id) + '/copy', 'POST', dashboardCopySchema, body);
export const setDashboardFavorite = (id: string, favorite: boolean) =>
  send<{favorite: boolean}>(dashboardDetail(id) + '/favorite', 'PUT', dashboardFavoriteSchema, {favorite});
export const updateDashboardDefault = (id: string | null) =>
  send<{ id: string | null }>(dashboardDefaultPath, 'PUT', dashboardDefaultSchema, { id });

function syncProjectSubscriptions(
  subscriptions: Map<string, () => void>, wanted: Set<string>, invalidate: (projectId: string, discard?: boolean) => void,
) {
  for (const [projectId, unsubscribe] of subscriptions) {
    if (wanted.has(projectId)) continue;
    unsubscribe();
    subscriptions.delete(projectId);
  }
  for (const projectId of wanted) {
    if (subscriptions.has(projectId)) continue;
    const unsubscribe = subscribeProject(projectId, event => {
      if (event.type.startsWith('issue.') || event.type === 'board.changed' || event.type === 'sprint.changed' ||
          event.type === 'releases.changed' || event.type === 'releases.assignments.changed' ||
          event.type === 'workflow.published' || event.type === 'customfields.values.changed' ||
          event.type.startsWith('issue-extras.') || event.type === 'links.changed' && !event.payload.issueId) invalidate(projectId);
      if (event.type === 'permissions.changed') invalidate(projectId, true);
    }, () => invalidate(projectId, true));
    subscriptions.set(projectId, unsubscribe);
  }
}

export function useDashboardData(dashboard: Dashboard, denied: () => void) {
  const [state, setState] = useState<{key: string; widgets: Map<string, DashboardGadgetView>}>();
  const retryRead = useRef<(widgetId: string, filterId?: string) => void>(null);
  const {id, version, share} = dashboard;
  const sharedProject = (share.kind === 'project' || share.kind === 'public') ? share.id : undefined;
  const widgetIds = dashboard.widgets.filter(widget => widget.kind !== 'unavailable').map(widget => widget.id).join(',');
  const countWidgetIds = dashboard.widgets.filter(widget => widget.kind === 'favoriteFilters' && widget.showIssueCount !== false)
    .map(widget => widget.id).join(',');
  const key = id + '/' + version + '/' + widgetIds;
  const onDenied = useEffectEvent(denied);

  useEffect(() => {
    let active = true;
    let checkingAccess = false;
    let nextRefresh = performance.now() + dashboardRefreshSeconds * 1000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ids = widgetIds ? widgetIds.split(',') : [];
    const countWidgets = new Set(countWidgetIds ? countWidgetIds.split(',') : []);
    const ready = new Set(ids);
    const inFlight = new Map<string, AbortController>();
    const subscriptions = new Map<string, () => void>();
    const scopes = new Map<string, string[]>();
    const dirty = new Set<string>();
    const counts = favoriteCountJobs({
      active: () => active,
      read: (widgetId, filterId, signal) => get<DashboardFavoriteCount>(favoriteCountPath(id, widgetId, filterId), {signal}),
      update: updateWidget,
      denied: checkAccess,
      settled: () => {
        sync();
        dispatch();
      },
    });
    const visible = () => document.visibilityState === 'visible';

    function checkAccess() {
      if (checkingAccess) return;
      checkingAccess = true;
      onDenied();
    }

    function updateWidget(widgetId: string, update: (before?: DashboardGadgetView) => DashboardGadgetView | undefined) {
      setState(before => {
        const widgets = new Map(before?.key === key ? before.widgets : undefined);
        const view = update(widgets.get(widgetId));
        if (view) widgets.set(widgetId, view);
        else widgets.delete(widgetId);
        return {key, widgets};
      });
    }

    function discardWidget(widgetId: string) {
      inFlight.get(widgetId)?.abort();
      counts.cancel(widgetId);
      dirty.delete(widgetId);
      ready.add(widgetId);
      updateWidget(widgetId, () => undefined);
    }

    function invalidate(projectId: string, discard = false) {
      const affected = new Set(projectId === sharedProject && discard ? ids
        : [...scopes].filter(([,projects]) => projects.includes(projectId)).map(([id]) => id));
      counts.invalidate(projectId, discard, affected);
      if (discard) {
        // An initial read may still be returning rows from before the permission change.
        for (const id of inFlight.keys()) if (!scopes.has(id)) affected.add(id);
        for (const id of affected) discardWidget(id);
        if (projectId === sharedProject) checkAccess();
      } else {
        for (const id of affected) dirty.add(id);
      }
      dispatch();
    }

    function sync() {
      const wanted = new Set([...scopes.values()].flat());
      if (sharedProject) wanted.add(sharedProject);
      for (const project of counts.projectIds) wanted.add(project);
      syncProjectSubscriptions(subscriptions, wanted, invalidate);
    }

    function dispatch() {
      if (!active || !visible()) return;
      const hasDirty = dirty.size > 0 || counts.dirty > 0;
      if (hasDirty && performance.now() >= nextRefresh) {
        for (const id of dirty) ready.add(id);
        dirty.clear();
        counts.refresh();
        nextRefresh = performance.now() + dashboardRefreshSeconds * 1000;
      }
      for (const id of ready) {
        if (inFlight.size + counts.inFlight >= dashboardParallelGadgets) break;
        if (inFlight.has(id)) continue;
        ready.delete(id);
        const controller = new AbortController();
        inFlight.set(id, controller);
        void load(id, controller.signal);
      }
      counts.dispatch(inFlight.size);
      if ((dirty.size || counts.dirty) && timer === undefined) {
        timer = setTimeout(() => {
          timer = undefined;
          dispatch();
        }, Math.max(0, nextRefresh - performance.now()));
      }
      if (!inFlight.size && !ready.size && !counts.inFlight && !counts.ready) checkingAccess = false;
    }

    async function load(widgetId: string, signal: AbortSignal) {
      let widget: DashboardWidgetData;
      try {
        widget = await get<DashboardWidgetData>(dashboardWidgetPath(id, widgetId), {signal});
      } catch (error) {
        const status = error instanceof RequestError ? error.status : 0;
        const code = codeOf(error);
        widget = {id: widgetId, rows: [], projectIds: scopes.get(widgetId) ?? [], error: {status, code, message: code}};
      }
      inFlight.delete(widgetId);
      if (!active) return;
      if (!signal.aborted) {
        if (widget.error?.status === 403 || widget.error?.status === 404) checkAccess();
        if (!widget.error) scopes.set(widgetId, widget.projectIds);
        counts.cancel(widgetId);
        if (countWidgets.has(widgetId)) counts.set(widgetId, widget.rows);
        sync();
        updateWidget(widgetId, () => widget);
      }
      dispatch();
    }

    function onVisibilityChange() {
      if (visible()) dispatch();
      else {
        clearTimeout(timer);
        timer = undefined;
      }
    }
    retryRead.current = (widgetId, filterId) => {
      if (filterId === undefined) discardWidget(widgetId);
      else if (!counts.retry(widgetId, filterId)) return;
      dispatch();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    sync();
    dispatch();
    return () => {
      active = false;
      retryRead.current = null;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      for (const controller of inFlight.values()) controller.abort();
      counts.abort();
      for (const unsubscribe of subscriptions.values()) unsubscribe();
    };
  }, [countWidgetIds, id, key, sharedProject, widgetIds]);

  return {
    results: state?.key === key ? state.widgets : undefined,
    retry: (widgetId: string, filterId?: string) => retryRead.current?.(widgetId, filterId),
  };
}

export const useDashboardDefault = (enabled = true) => useResource<{ id: string | null }>(enabled ? dashboardDefaultPath : null);
