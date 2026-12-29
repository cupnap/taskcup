import {useCallback, useEffect, useRef, useState} from 'react';
import type {RecentIssue} from '@taskcup/shared';
import {subscribeProject} from '../../realtime';
import {useSteadyPages, useSteadyResource} from '../../ui/steady-reads';
import {useNavigationState} from './navigation-state';

type LocatedIssue = {projectId: string};
const accessRefreshDelay = 100;

// Joining the rooms of several projects answers one by one; a single reread covers them all.
function useAccessRevision() {
  const [revision, setRevision] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => {
    clearTimeout(timer.current);
    timer.current = undefined;
  }, []);
  const refresh = useCallback(() => {
    timer.current ??= setTimeout(() => {
      timer.current = undefined;
      setRevision(value => value + 1);
    }, accessRefreshDelay);
  }, []);
  return [revision, refresh] as const;
}

function useRefreshIssueAccess(items: readonly LocatedIssue[] | undefined, refresh: () => void) {
  const watching = useRef(new Map<string, () => void>());
  const key = items && [...new Set(items.map(issue => issue.projectId))].sort().join(',');

  useEffect(() => {
    const subscriptions = watching.current;
    return () => {
      for (const stop of subscriptions.values()) stop();
      subscriptions.clear();
    };
  }, []);

  useEffect(() => {
    // Keep listening to the last result while currently visible issues are reread.
    if (key === undefined) return;
    const projects = new Set(key ? key.split(',') : []);
    const subscriptions = watching.current;
    for (const [projectId, stop] of subscriptions) {
      if (projects.has(projectId)) continue;
      stop();
      subscriptions.delete(projectId);
    }
    for (const projectId of projects) {
      if (subscriptions.has(projectId)) continue;
      subscriptions.set(projectId, subscribeProject(projectId, () => {}, refresh, {resyncOnJoin: true}));
    }
  }, [key, refresh]);
}

export function useVisibleIssueResource<T extends LocatedIssue>(path: string | null, revision = 0) {
  const [accessRevision, refreshAccess] = useAccessRevision();
  const result = useSteadyResource<{items: T[]}>(path, revision + accessRevision);
  useRefreshIssueAccess(path ? result.data?.items : [], refreshAccess);
  return result;
}

export function useRecentIssueResource(enabled: boolean) {
  const {historyVersion} = useNavigationState();
  return useVisibleIssueResource<RecentIssue>(enabled ? '/views/recent-issues?limit=5' : null, historyVersion);
}

export function useVisibleIssuePages<T extends LocatedIssue>(path: string, revision = 0) {
  const [accessRevision, refreshAccess] = useAccessRevision();
  const result = useSteadyPages<T>(path, revision + accessRevision);
  useRefreshIssueAccess(result.loaded ? result.items : undefined, refreshAccess);
  return result;
}
