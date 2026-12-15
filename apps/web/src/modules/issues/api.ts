import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  checklistItemStateSchema, createIssueSchema, documentReferences, mentionKey, updateIssueSchema,
  type Issue, type IssueCreation, type IssueMention, type IssueAttachment, type IssueOptions, type IssuePatch, type IssuePerson,
  type IssueSearchResult, type NewIssue, type Page, type Project, type RichDocument, type RosterMember,
} from '@taskcup/shared';
import { get, send, upload } from '../../client';
import { usePages, useResource } from '../../ui/hooks';
import {useDemoMode} from '../demo/Demo';

export const projectPath = (projectId: string) => '/projects/' + encodeURIComponent(projectId);
export const issuePath = (key: string) => '/issues/' + encodeURIComponent(key);
const issuePagePrefix = '/browse/';
export const issuePagePattern = issuePagePrefix + ':issueKey';
export const issuePage = (key: string) => issuePagePrefix + encodeURIComponent(key);
export const createIssue = (projectId: string, fields: NewIssue) =>
  send<IssueCreation>(projectPath(projectId) + '/issues', 'POST', createIssueSchema, fields);
export const patchIssue = (key: string, fields: IssuePatch) =>
  send<Issue>(issuePath(key), 'PATCH', updateIssueSchema, fields);
export function issueFormText(form: FormData, name: string) {
  const value = form.get(name);
  return typeof value === 'string' ? value : '';
}

export const splitLabels = (value: string) =>
  value.split(',').map((label) => label.trim()).filter(Boolean);

export function useIssueOptions(projectId: string | undefined) {
  return useResource<IssueOptions>(projectId ? projectPath(projectId) + '/issue-options' : null);
}
export function useIssueMembers(projectId: string | undefined, version = 0) {
  return usePages<RosterMember>(projectId ? projectPath(projectId) + '/members' : null, version);
}
export function useIssueProjects(version: number, enabled = true) {
  return usePages<Project>(enabled ? '/projects' : null, version);
}

export function useDelayed<T>(value: T, delay = 225) {
  const [delayed, setDelayed] = useState(value);
  useEffect(() => {
    const timeout = window.setTimeout(() => setDelayed(value), delay);
    return () => window.clearTimeout(timeout);
  }, [value, delay]);
  return delayed;
}
export function useIssueSearch(query: string, projectId?: string, hierarchyLevel?: number) {
  const value = query.trim();
  const delayed = useDelayed(value);
  const params = new URLSearchParams({q: delayed});
  let path = projectId ? projectPath(projectId) + '/issues' : '/issues/search';
  if (hierarchyLevel !== undefined) {
    path = '/issues/search';
    params.set('hierarchyLevel', String(hierarchyLevel));
    if (projectId) params.set('projectId', projectId);
  }
  const results = usePages<IssueSearchResult>(delayed ? path + '?' + params : null);
  return value === delayed
    ? results
    : {...results, items: [], loaded: false, hasMore: false, error: undefined};
}

export const uploadAttachment = (key:string,file:File) => upload<IssueAttachment>(issuePath(key)+'/attachments',file);

// A live refresh can keep the current rows mounted while the replacement page arrives.
export function useLiveIssuePages<T>(path: string | null, version: number) {
  const result = usePages<T>(path, version);
  const [previous, setPrevious] = useState<{path: string; items: T[]}>();
  useEffect(() => {
    if (path && result.loaded && !result.error) setPrevious({path, items: result.items});
  }, [result.loaded, result.items, result.error, path]);
  if (!path || result.loaded || result.error || previous?.path !== path) return result;
  return {...result, items: previous.items, loaded: true, hasMore: false};
}

export const attachmentUrl = (key: string, id: string) => '/api' + issuePath(key) + '/attachments/' + encodeURIComponent(id);

export type MentionScope = {projectId: string} & ({issueKey: string} | {parentId?: string; assigneeId?: string});
export function mentionPath(scope: MentionScope) {
  return 'issueKey' in scope ? issuePath(scope.issueKey) + '/mentions' : projectPath(scope.projectId) + '/issue-mentions';
}
export async function searchMentionPeople(scope: MentionScope, query: string, signal?: AbortSignal, accessPath?: string) {
  const args = new URLSearchParams({q: query.trim().slice(0, 120), limit: '8'});
  if ('parentId' in scope && scope.parentId) args.set('parentId', scope.parentId);
  if ('assigneeId' in scope && scope.assigneeId) args.set('assigneeId', scope.assigneeId);
  const [page, candidates] = await Promise.all([
    get<Page<IssueMention>>(mentionPath(scope) + '?' + args + '&includeTeams=true', {signal}),
    accessPath && query.trim().length >= 2
      ? get<Page<IssuePerson>>(accessPath + '/candidates?' + args, {signal}).catch(() => undefined) : undefined,
  ]);
  if (signal?.aborted) return [];
  if (!candidates) return page.items;
  return [...page.items, ...candidates.items.filter(person =>
    !page.items.some(visible => mentionKey(visible) === person.id)).map(person => ({id: person.id, name: person.name, withoutAccess:true as const}))];
}

export const toggleChecklistItem = (key: string, localId: string, state: 'TODO' | 'DONE') =>
  send<Issue>(issuePath(key) + '/checklist/' + encodeURIComponent(localId), 'PUT', checklistItemStateSchema, {state});

// Embedded files resolve only against the attachments of the issue; a missing reference keeps loading pages until found.
export function useIssueMedia(key: string, documents: (RichDocument | undefined)[], version: number) {
  const result = usePages<IssueAttachment>(useDemoMode() ? null : issuePath(key) + '/attachments', version);
  const wanted = useMemo(() => [...new Set(documents.flatMap((document) => document ? documentReferences(document).mediaIds : []))],
    [documents]);
  const known = useMemo(() => new Map(result.items.map((item) => [item.id, item])), [result.items]);
  const missing = wanted.some((id) => !known.has(id));
  const {hasMore, busy, more} = result;
  useEffect(() => {
    if (missing && hasMore && !busy) more();
  }, [missing, hasMore, busy, more]);
  const media = useCallback((id: string) => {
    const item = known.get(id);
    return item ? {url: attachmentUrl(key, item.id), name: item.name, preview: item.preview} : undefined;
  }, [known, key]);
  const name = useCallback((id: string) => known.get(id)?.name, [known]);
  return {media, name, attachments: result};
}
