import {useCallback, useEffect, useMemo, useState} from 'react';
import {canBulkChange, type Action, type Board, type BoardIssue, type BulkChangeAction, type Project} from '@taskcup/shared';
import {get} from '../../client';
import {projectPath} from '../issues/api';
import type {BoardProject} from './api';

type CardAction = Extract<Action, 'board.rank' | 'issue.edit' | 'issue.assign' | 'issue.comment' | 'permissions.security'> | BulkChangeAction;

export function useBoardCardScope(board: Board, project: BoardProject, revision: number, readOnly = false) {
  const [lookup, setLookup] = useState<{key: string; actions: Map<string, Action[]>}>();
  const key = board.id + ':' + project.id + ':' + revision;
  const requests = useMemo(() => ({pending:new Set<string>(), active:true}), [key]);
  const projects = useMemo(() => new Map(board.statuses.map(status => [status.id, status.projectId])), [board.statuses]);
  const known = lookup?.key === key ? lookup.actions : undefined;
  const projectOf = useCallback((issue: BoardIssue) => board.filterId ? projects.get(issue.statusId) : project.id,
    [board.filterId, projects, project.id]);

  useEffect(() => {
    requests.active = true;
    return () => {requests.active = false;};
  }, [requests]);

  const watch = useCallback((issues: readonly BoardIssue[]) => {
    if (readOnly || !board.filterId) return;
    for (const id of new Set(issues.map(projectOf))) {
      if (!id || id === project.id || requests.pending.has(id)) continue;
      requests.pending.add(id);
      // Only projects represented in loaded cards need additional action checks.
      void get<Project>(projectPath(id), {background:true}).then(({actions}) => {
        if (requests.active) setLookup(previous => ({
          key, actions:new Map(previous?.key === key ? previous.actions : []).set(id, actions),
        }));
      }, () => undefined);
    }
  }, [board.filterId, key, project.id, projectOf, readOnly, requests]);

  function actionsFor(issue:BoardIssue) {
    const id = projectOf(issue);
    return id === project.id ? project.actions : id ? known?.get(id) : undefined;
  }

  function allows(action:CardAction,issue:BoardIssue) {
    return !readOnly && !!actionsFor(issue)?.includes(action);
  }

  return {
    watch, allows,
    any: (action: CardAction) => !readOnly && (project.actions.includes(action) ||
      [...(known?.values() ?? [])].some(actions => actions.includes(action))),
    version: (issue: BoardIssue) => !!project.id && projectOf(issue) === project.id && allows('issue.edit', issue),
    bulk: (issue: BoardIssue) => canBulkChange(action => allows(action, issue)),
  };
}

export type BoardCardScope = ReturnType<typeof useBoardCardScope>;
