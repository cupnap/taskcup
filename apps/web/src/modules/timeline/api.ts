import {useEffect, useRef, useState} from 'react';
import {createIssueLinkSchema, timelineSettingsSchema, type IssueLink, type TimelineSettings, type TimelineSnapshot} from '@taskcup/shared';
import {command, get, RequestError, send} from '../../client';
import {codeOf} from '../../ui/hooks';
import {issuePath, projectPath} from '../issues/api';

export function addTimelineDependency(source: string, target: string) {
  return send<IssueLink>(issuePath(source) + '/links', 'POST', createIssueLinkSchema, {type: 'blocks', targetKey: target});
}

export function removeTimelineDependency(source: string, id: string) {
  return command(issuePath(source) + '/links/' + encodeURIComponent(id), 'DELETE');
}

export const timelineSettingsPath = (id: string) => projectPath(id) + '/timeline/settings';
export const saveTimelineSettings = (id: string, settings: TimelineSettings) =>
  send<TimelineSettings>(timelineSettingsPath(id), 'PUT', timelineSettingsSchema, settings);

function mergePage(previous: TimelineSnapshot, next: TimelineSnapshot): TimelineSnapshot {
  const items = new Map(previous.items.map(item => [item.id, item]));
  const dependencies = new Map(previous.dependencies.map(item => [item.id, item]));
  for (const item of next.items) items.set(item.id, item);
  for (const dependency of next.dependencies) dependencies.set(dependency.id, dependency);
  return {
    ...previous, items: [...items.values()], dependencies: [...dependencies.values()], nextCursor: next.nextCursor,
  };
}

function refreshWindow(previous: TimelineSnapshot, next: TimelineSnapshot): TimelineSnapshot {
  if (!next.nextCursor || !next.items.every((item, index) => item.id === previous.items[index]?.id)) return next;
  const refreshed = new Set(next.items.map(item => item.id));
  const otherDependencies = previous.dependencies.filter(edge => !refreshed.has(edge.sourceId) && !refreshed.has(edge.targetId));
  return {
    ...next,
    items: [...next.items, ...previous.items.slice(next.items.length)],
    dependencies: [...next.dependencies, ...otherDependencies],
    nextCursor: previous.nextCursor,
  };
}

type TimelineState = {
  key: string;
  data?: {scope: string; generation: string; snapshot: TimelineSnapshot};
  error?: string;
  busy: boolean;
};
export function useTimeline(projectId: string, query: URLSearchParams, revision: number, accessRevision: number) {
  const path = projectPath(projectId) + '/timeline?' + query;
  const filters = new URLSearchParams(query);
  filters.delete('from');
  filters.delete('to');
  const scope = accessRevision + ':' + projectId + '?' + filters;
  const generation = revision + ':' + scope;
  const key = generation + ':' + path;
  const [page, setPage] = useState<{
    key: string; cursor: string; childScheduling: TimelineSnapshot['childScheduling']; sprintScope: string;
  }>();
  const consumed = useRef<typeof page>(undefined);
  const [state, setState] = useState<TimelineState>();

  useEffect(() => {
    let current = true;
    const requested = page?.key === key && page !== consumed.current ? page : undefined;
    consumed.current = page;
    setState(previous => ({
      key, data: previous?.data?.scope === scope ? previous.data : undefined, busy: true,
    }));
    async function load() {
      if (!requested) return {next: await get<TimelineSnapshot>(path), more: false};
      const next = await get<TimelineSnapshot>(path + '&' + new URLSearchParams({cursor: requested.cursor}));
      if (next.sprintScope === requested.sprintScope && next.childScheduling === requested.childScheduling)
        return {next, more: true};
      if (current) setState({key, busy: true});
      return {next: await get<TimelineSnapshot>(path), more: false};
    }
    void load().then(({next, more}) => {
      if (current) setState(previous => {
        const data = previous?.data;
        const prior = data?.generation === generation && data.snapshot.sprintScope === next.sprintScope
          && data.snapshot.childScheduling === next.childScheduling ? data.snapshot : undefined;
        const snapshot = prior ? (more ? mergePage(prior, next) : refreshWindow(prior, next)) : next;
        return {key, data: {scope, generation, snapshot}, busy: false};
      });
    }, cause => {
      const accessLost = cause instanceof RequestError && [401, 403, 404].includes(cause.status);
      if (current) setState(previous => ({
        key, busy: false, error: codeOf(cause),
        data: !accessLost && previous?.data?.scope === scope ? previous.data : undefined,
      }));
    });
    return () => {current = false;};
  }, [key, scope, generation, path, page]);

  const current = state?.key === key ? state : undefined;
  const snapshot = state?.data?.scope === scope ? state.data.snapshot : undefined;
  const busy = !current || current.busy;
  function more() {
    if (!busy && snapshot?.nextCursor)
      setPage({key, cursor: snapshot.nextCursor, childScheduling: snapshot.childScheduling, sprintScope: snapshot.sprintScope});
  }
  return {snapshot, error: current?.error, busy, more};
}
