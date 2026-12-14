import {useCallback, useEffect, useRef, useState} from 'react';
import type {RecentIssue} from '@taskcup/shared';
import {subscribeProject} from '../../realtime';
import {usePages, useResource} from '../../ui/hooks';
import {useNavigationState} from './navigation-state';

type LocatedIssue = {projectId: string};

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
  const [accessRevision, setAccessRevision] = useState(0);
  const refreshAccess = useCallback(() => setAccessRevision(version => version + 1), []);
  const result = useResource<{items: T[]}>(path, undefined, revision + accessRevision);
  useRefreshIssueAccess(path ? result.data?.items : [], refreshAccess);
  return result;
}

export function useRecentIssueResource(enabled: boolean) {
  const {historyVersion} = useNavigationState();
  return useVisibleIssueResource<RecentIssue>(enabled ? '/views/recent-issues?limit=5' : null, historyVersion);
}

export function useVisibleIssuePages<T extends LocatedIssue>(path: string, revision = 0) {
  const [accessRevision, setAccessRevision] = useState(0);
  const refreshAccess = useCallback(() => setAccessRevision(version => version + 1), []);
  const result = usePages<T>(path, revision + accessRevision);
  useRefreshIssueAccess(result.loaded ? result.items : undefined, refreshAccess);
  return result;
}
