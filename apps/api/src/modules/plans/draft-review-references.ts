import type {Actor, Plan, PlanDraftReviewItem} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import type {AccessService} from '../../core';
import {readableFilterSharing} from '../query';
import {draftIssueScope} from './draft-preview';
import type {PlanWorkItems} from './work-items';
import {rebind} from './work-sql';

const fields = ['parentId','sprintId'] as const;
type ReferenceField = typeof fields[number];
type Label = {id:string; label:string};

function idsFor(items:readonly PlanDraftReviewItem[], key:ReferenceField) {
  return [...new Set(items.flatMap(({before,patch}) => [before[key],patch[key]].filter((id):id is string => !!id)))];
}

async function parentLabels(client:PoolClient,access:AccessService,items:PlanWorkItems,actor:Actor,plan:Plan,scenario:string,
  projects:ReadonlySet<string>,ids:readonly string[]) {
  if (!ids.length) return [];
  const saved = await items.workItemScope(client,actor,plan,ids);
  const scope = draftIssueScope(saved,scenario,access,actor,projects,ids);
  const {rows} = await client.query<Label>(`
    SELECT i.id,CASE WHEN i.number<0 THEN i.title ELSE p.key||'-'||i.number||' · '||i.title END AS label
    FROM (${scope.sql}) i JOIN projects p ON p.id=i.project_id`,[...scope.values]);
  return rows;
}

async function sprintLabels(client:PoolClient,access:AccessService,actor:Actor,ids:readonly string[]) {
  if (!ids.length) return [];
  const values:unknown[] = [ids];
  const bind = (value:unknown) => '$' + values.push(value);
  const sprintGrants = rebind(access.accessibleProjects(actor,'board.view','read'),bind);
  const filters = readableFilterSharing(access,actor,'f');
  const filterPredicate = rebind({sql:filters.predicate,values:filters.values},bind);
  const {rows} = await client.query<Label>(`
    SELECT s.id,s.name AS label FROM board_sprints s JOIN boards b ON b.id=s.board_id
    WHERE s.id=ANY($1::uuid[]) AND s.deleted_at IS NULL
      AND s.project_id IN (SELECT id FROM (${sprintGrants}) allowed)
      AND (b.filter_id IS NULL OR b.filter_id IN (SELECT f.id FROM query_saved_filters f WHERE ${filterPredicate}))`,values);
  return rows;
}

export async function resolvePlanDraftReviewReferences(client:PoolClient,access:AccessService,workItems:PlanWorkItems,
  actor:Actor,plan:Plan,scenario:string,draftProjects:ReadonlySet<string>,items:PlanDraftReviewItem[]) {
  const parents = await parentLabels(client,access,workItems,actor,plan,scenario,draftProjects,idsFor(items,'parentId'));
  const sprints = await sprintLabels(client,access,actor,idsFor(items,'sprintId'));
  const labels = {
    parentId:new Map(parents.map(({id,label}) => [id,label])),
    sprintId:new Map(sprints.map(({id,label}) => [id,label])),
  };
  for (const item of items) {
    for (const field of fields) {
      const beforeId = item.before[field];
      const afterId = item.patch[field];
      const before = beforeId ? labels[field].get(beforeId) ?? null : null;
      const after = afterId ? labels[field].get(afterId) ?? null : null;
      if (beforeId && before === null) delete item.before[field];
      if (afterId && after === null) {
        delete item.patch[field];
        item.canEdit = false;
      }
      if ((afterId === null || after !== null) && (before !== null || after !== null)) {
        item.references ??= {};
        item.references[field] = {before,after};
      }
    }
  }
}
