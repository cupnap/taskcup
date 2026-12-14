import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { maxIssueKeyLength, queryGlobalSearchSchema, type BoardSummary, type Project, type QueryIssue, type QuerySavedFilter } from '@taskcup/shared';
import { useText, type MessageKey } from '../../i18n';
import { usePages, useResource } from '../../ui/hooks';
import { useSession } from '../../session';
import { issuePage, useDelayed } from '../issues/api';
import { quickTql } from '../query/editor';
import type { KeyboardCommand } from './commands';

export const workCategories = {
  issues: 'issues.list',
  projects: 'workspace.projects',
  boards: 'boards.tab',
  filters: 'query.filters',
} satisfies Record<string, MessageKey>;
export type WorkCategory = keyof typeof workCategories;

export function useWorkLookup(active: boolean, query: string) {
  const {locale} = useText();
  const {user, projectVersion} = useSession();
  const navigate = useNavigate();
  const [selected, select] = useState<WorkCategory>();
  const enabled = {
    issues: user?.actions?.includes('query.search'),
    projects: user?.actions?.includes('project.list'),
    boards: user?.actions?.includes('board.read'),
    filters: user?.actions?.includes('query.search'),
  };
  const category = selected && enabled[selected] ? selected : (Object.keys(workCategories) as WorkCategory[]).find(key => enabled[key]) ?? 'issues';
  const text = query.trim();
  const delayed = useDelayed(text);
  const scope = (target: WorkCategory) => active && category === target && !!enabled[target];
  const issueText = queryGlobalSearchSchema.safeParse({text});
  const issuePath = issueText.success ? '/query/global?' + new URLSearchParams(issueText.data)
    : text.length > maxIssueKeyLength && !text.includes('\0')
      ? '/query/search?' + new URLSearchParams({q:quickTql(text), limit:'10'})
      : null;
  const issues = useResource<{items: QueryIssue[]}>(scope('issues') && text === delayed ? issuePath : null);
  const projects = usePages<Project>(scope('projects') ? '/projects' : null, projectVersion);
  const boards = usePages<BoardSummary>(scope('boards') ? '/boards' : null);
  const filters = usePages<QuerySavedFilter>(scope('filters') ? '/query/filters' : null);
  const list = category === 'projects' ? projects : category === 'boards' ? boards : filters;
  const lower = text.toLocaleLowerCase(locale);
  const matches = (label: string) => label.toLocaleLowerCase(locale).includes(lower);

  function result(id: string, label: string, path: string): KeyboardCommand {
    return {id, label, group:'navigation', run: () => {void navigate(path);}};
  }
  if (!active) return {category, select, enabled, commands: []};
  if (category === 'issues') return {
    category, select, enabled,
    commands: text === delayed ? (issues.data?.items ?? []).map(item => result(item.id, item.key + ' · ' + item.title, issuePage(item.key))) : [],
    error: issues.error,
    busy: scope('issues') && !!issuePath && (text !== delayed || !issues.data && !issues.error),
  };
  return {
    category, select, enabled,
    commands: list.items.flatMap(item => {
      const label = 'key' in item ? item.key + ' · ' + item.name : item.name;
      if (!matches(label)) return [];
      const prefix = category === 'projects' ? '/projects/' : category === 'boards' ? '/boards/' : '/search/filters/';
      return [result(item.id, label, prefix + encodeURIComponent(item.id))];
    }),
    busy: list.busy || !list.loaded && !list.error,
    error: list.error,
    more: list.hasMore ? list.more : undefined,
  };
}
