import type {IssueListItem, IssuePage, IssueSearchResult} from '@taskcup/shared';
import type {visibleIssues} from '../../core';
import type {IssueConnection} from './reader';
import {issueKey} from './reader-projection';

export async function addListRelations(pool:IssueConnection, items: IssueListItem[], visible: ReturnType<typeof visibleIssues>,
  projectId: string, page: IssuePage) {
  const ids = items.map(({id}) => id);
  const selected = '$' + (visible.values.length + 1);
  const project = '$' + (visible.values.length + 2);
  const values = [...visible.values, ids, projectId];
  if (page.hierarchy || page.parentId) {
    const {rows} = await pool.query<{id: string}>(`SELECT parent.id
      FROM unnest(${selected}::uuid[]) AS parent(id)
      JOIN LATERAL (SELECT 1 FROM (${visible.sql}) child
        WHERE child.project_id=${project} AND child.parent_id=parent.id LIMIT 1) child ON true`, values);
    const parents = new Set(rows.map(({id}) => id));
    for (const item of items) item.hasChildren = parents.has(item.id);
  }
  if (page.epics || page.groupBy === 'epic') await addEpicGroups(pool, items, visible);
}

async function addEpicGroups(pool:IssueConnection, items: IssueListItem[], visible: ReturnType<typeof visibleIssues>) {
  let parents = new Map<string, IssueListItem[]>();
  const collect = (map: Map<string, IssueListItem[]>, id: string, related: IssueListItem[]) => {
    const group = map.get(id);
    if (group) group.push(...related);
    else map.set(id, related);
  };
  for (const item of items) {
    const {id, title, projectId, key, type, parentId} = item;
    if (type.epic) item.epic = {id, title, projectId, key};
    else if (parentId) collect(parents, parentId, [item]);
  }
  // Resolve each distinct ancestor once per depth, over IDs from the
  // current page, so sparse hierarchy imports do not scan the issue heap.
  for (let depth = 0; parents.size && depth < 32; depth++) {
    const {rows} = await pool.query<IssueSearchResult & {epic: boolean; parentId: string | null}>(`
      SELECT i.id,i.title,${issueKey} AS key,i.project_id AS "projectId",i.parent_id AS "parentId",t.epic
      FROM unnest($${visible.values.length+1}::uuid[]) requested(id)
      JOIN LATERAL (SELECT ancestor.id,ancestor.title,ancestor.number,ancestor.project_id,ancestor.parent_id,ancestor.type_id
        FROM (${visible.sql}) ancestor WHERE ancestor.id=requested.id LIMIT 1) i ON TRUE
      JOIN issue_types t ON t.id=i.type_id JOIN projects p ON p.id=i.project_id
    `, [...visible.values, [...parents.keys()]]);
    const next = new Map<string, IssueListItem[]>();
    for (const {epic, parentId, ...reference} of rows) {
      const related = parents.get(reference.id)!;
      if (epic) {
        for (const item of related) item.epic = reference;
      } else if (parentId) {
        collect(next, parentId, related);
      }
    }
    parents = next;
  }
}
