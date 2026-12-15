import {useState} from 'react';
import type {SetURLSearchParams} from 'react-router-dom';
import {issueListGroupingSchema,listGroupingChangeSchema,type ListGroupingPreference} from '@taskcup/shared';
import {get,send} from '../../client';
import {useDemoMode} from '../demo/Demo';
import {useSession} from '../../session';
import {codeOf,useResource,useTask} from '../../ui/hooks';
import type {IssueListGrouping, IssueListItem} from '@taskcup/shared';
import type {MessageKey} from '../../i18n';

export const groupNames: Record<IssueListGrouping, MessageKey> = {
  sprint: 'boards.sprint', labels: 'issues.field.labels', assignee: 'issues.field.assignee', status: 'issues.field.status',
  priority: 'issues.field.priority', epic: 'views-list.epic', parent: 'issues.field.parent', type: 'issues.field.type',
  category: 'categories.field', component: 'views-list.component', version: 'views-list.version', affectedVersion: 'views-list.affectedVersion',
};
export const emptyGroups: Partial<Record<IssueListGrouping, MessageKey>> = {
  sprint: 'views-list.noSprint', labels: 'views-list.noLabels', assignee: 'issues.unassigned', epic: 'views-list.noEpic',
  category: 'categories.uncategorized', parent: 'views-list.noParent', component: 'views-list.noComponent',
  version: 'views-list.noVersion', affectedVersion: 'views-list.noAffectedVersion',
};

export function groupIssues(rows: IssueListItem[], group: IssueListGrouping | null, locale: string) {
  if (!group) return [{id: '', label: null, items: rows}];
  const groups = new Map<string, {id: string; label: string | null; items: IssueListItem[]}>();
  for (const issue of rows) {
    const memberships = issue.groupValues?.length ? issue.groupValues : [{id: '', name: null}];
    for (const {id, name} of memberships) {
      const previous = groups.get(id);
      if (previous) previous.items.push(issue);
      else groups.set(id, {id, label: name, items: [issue]});
    }
  }
  return [...groups.values()].sort((a, b) => a.label === null ? 1 : b.label === null ? -1 : a.label.localeCompare(b.label, locale));
}

const preferencePath = '/views/list-grouping';

export function useListGrouping(params:URLSearchParams,setParams:SetURLSearchParams) {
  const {user} = useSession();
  const demo = useDemoMode();
  const canReadGrouping = !demo && !!user?.actions?.includes('views.personal.read');
  const canSaveGrouping = !demo && !!user?.actions?.includes('views.personal.write');
  const savedGrouping = useResource<ListGroupingPreference>(canReadGrouping ? preferencePath : null);
  const [groupChoice, setGroupChoice] = useState<ListGroupingPreference>();
  const groupTask = useTask();
  const explicitGroup = issueListGroupingSchema.safeParse(params.get('group')).data;
  const preference = groupChoice ?? savedGrouping.data;
  const selectedGroup = explicitGroup ?? preference?.groupBy ?? null;
  const groupingReady = !canReadGrouping || !!preference || !!savedGrouping.error;
  function chooseGroup(value: string) {
    if (groupTask.busy) return;
    const groupBy = issueListGroupingSchema.safeParse(value).data ?? null;
    void groupTask.run(async () => {
      if (canSaveGrouping && preference) {
        try {
          const saved = await send<ListGroupingPreference>(preferencePath, 'PUT', listGroupingChangeSchema,
            {groupBy, expected: preference.groupBy});
          setGroupChoice(saved);
        } catch (error) {
          if (codeOf(error) === 'LIST_GROUPING_STALE')
            setGroupChoice(await get<ListGroupingPreference>(preferencePath));
          throw error;
        }
      } else {
        setGroupChoice({groupBy});
      }
      if (params.has('group')) setParams(current => {
        const next = new URLSearchParams(current);
        next.delete('group');
        return next;
      }, {replace: true, preventScrollReset: true});
    });
  }

  return {selectedGroup,explicitGroup,groupingReady,groupTask,groupError:groupTask.error ?? savedGrouping.error,chooseGroup};
}
