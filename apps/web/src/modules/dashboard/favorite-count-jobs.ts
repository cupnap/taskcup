import {dashboardParallelGadgets, type DashboardFavoriteCount, type DashboardWidgetData} from '@taskcup/shared';
import {RequestError} from '../../client';

type FavoriteCount = DashboardFavoriteCount['count'] | 'failed' | 'invalid';
type FavoriteCountJob = {widgetId: string; filterId: string; projectIds?: string[]};
export type DashboardGadgetView = DashboardWidgetData & {favoriteCounts?: ReadonlyMap<string, FavoriteCount>};
export type UpdateGadget = (id: string, update: (before?: DashboardGadgetView) => DashboardGadgetView | undefined) => void;

type CountsOptions = {
  active: () => boolean;
  read: (widgetId: string, filterId: string, signal: AbortSignal) => Promise<DashboardFavoriteCount>;
  update: UpdateGadget;
  denied: () => void;
  settled: () => void;
};

const retryableCount = (error: RequestError) =>
  error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500 || error.code === 'TQL_TIMEOUT';

export function favoriteCountJobs({active, read, update, denied, settled}: CountsOptions) {
  const jobs = new Map<string, Map<string, FavoriteCountJob>>();
  const ready = new Set<FavoriteCountJob>();
  const dirty = new Set<FavoriteCountJob>();
  const inFlight = new Map<FavoriteCountJob, AbortController>();

  function showCount({widgetId, filterId}: FavoriteCountJob, value?: FavoriteCount) {
    update(widgetId, widget => {
      if (!widget) return;
      const favoriteCounts = new Map(widget.favoriteCounts);
      if (value === undefined) favoriteCounts.delete(filterId);
      else favoriteCounts.set(filterId, value);
      return {...widget, favoriteCounts};
    });
  }

  async function load(job: FavoriteCountJob, signal: AbortSignal) {
    const {widgetId, filterId} = job;
    try {
      const value = await read(widgetId, filterId, signal);
      if (!active() || signal.aborted) return;
      job.projectIds = value.projectIds;
      showCount(job, value.count);
    } catch (error) {
      if (!active() || signal.aborted) return;
      if (error instanceof RequestError && (error.status === 403 || error.status === 404)) {
        // A list response and its separate count may straddle an access change.
        jobs.get(widgetId)?.delete(filterId);
        ready.delete(job);
        dirty.delete(job);
        update(widgetId, widget => {
          if (!widget) return;
          const favoriteCounts = new Map(widget.favoriteCounts);
          favoriteCounts.delete(filterId);
          return {...widget, favoriteCounts, rows: widget.rows.filter(row => row.id !== filterId)};
        });
        denied();
      } else {
        showCount(job, error instanceof RequestError && !retryableCount(error) ? 'invalid' : 'failed');
      }
    } finally {
      inFlight.delete(job);
      if (active()) settled();
    }
  }

  return {
    get inFlight() {return inFlight.size;},
    get ready() {return ready.size;},
    get dirty() {return dirty.size;},
    get projectIds() {
      return [...jobs.values()].flatMap(counts => [...counts.values()].flatMap(job => job.projectIds ?? []));
    },

    set(widgetId: string, rows: DashboardWidgetData['rows']) {
      const counts = new Map<string, FavoriteCountJob>();
      for (const row of rows) if (row.count === null && typeof row.id === 'string') {
        const job = {widgetId, filterId: row.id};
        counts.set(row.id, job);
        ready.add(job);
      }
      jobs.set(widgetId, counts);
    },

    cancel(widgetId: string) {
      for (const job of jobs.get(widgetId)?.values() ?? []) {
        ready.delete(job);
        dirty.delete(job);
        inFlight.get(job)?.abort();
      }
      jobs.delete(widgetId);
    },

    invalidate(projectId: string, discard: boolean, affected: Set<string>) {
      for (const counts of jobs.values()) {
        for (const job of counts.values()) {
          if (discard) {
            if (job.projectIds?.includes(projectId) || !job.projectIds && inFlight.has(job)) affected.add(job.widgetId);
          } else if (job.projectIds?.includes(projectId)) {
            dirty.add(job);
          }
        }
      }
    },

    refresh() {
      for (const job of dirty) ready.add(job);
      dirty.clear();
    },

    dispatch(gadgetsInFlight: number) {
      for (const job of ready) {
        // Keep one slot free for gadget data even when the favorite list is long.
        if (gadgetsInFlight + inFlight.size >= dashboardParallelGadgets || inFlight.size >= dashboardParallelGadgets - 1) break;
        if (inFlight.has(job)) continue;
        ready.delete(job);
        const controller = new AbortController();
        inFlight.set(job, controller);
        void load(job, controller.signal);
      }
    },

    retry(widgetId: string, filterId: string) {
      const job = jobs.get(widgetId)?.get(filterId);
      if (!job) return false;
      dirty.delete(job);
      ready.add(job);
      showCount(job);
      return true;
    },

    abort() {
      for (const controller of inFlight.values()) controller.abort();
    },
  };
}
