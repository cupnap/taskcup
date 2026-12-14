import type {Actor, QueryIssue} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {visibleIssues, type AccessService} from '../../core';

export async function lockSubscriptionIssues(access:AccessService,client:PoolClient,actor:Actor,items:QueryIssue[]) {
  if (!items.length) return items;
  const ids = items.map(item => item.id);
  await client.query('SELECT id FROM issues WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE',[ids]);
  const visible = visibleIssues(access,actor);
  const {rows} = await client.query<QueryIssue>(`SELECT i.id,p.key||'-'||i.number AS key,i.title,i.project_id AS "projectId"
    FROM (${visible.sql}) i JOIN projects p ON p.id=i.project_id
    WHERE i.id=ANY($${visible.values.length+1}::uuid[])
      AND i.project_id NOT IN (SELECT policy_blocked_projects('export'))`,[...visible.values,ids]);
  const byId = new Map(rows.map(issue => [issue.id,issue]));
  return ids.flatMap(id => byId.get(id) ?? []);
}
