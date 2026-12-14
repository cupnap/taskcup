import {activityRestriction, activityVisibility} from '../../core/activity-audience';
import type {Actor, WorklogVisibility} from '@taskcup/shared';
import type {PoolClient} from 'pg';
export {readableWorklog} from '../../core/worklog-read-sql';

export const visibilityFromRestriction = activityVisibility;

export function worklogRestriction(client:PoolClient, actor:Actor, projectId:string, visibility:WorklogVisibility|null) {
  return activityRestriction(client,actor,projectId,visibility,'Worklog visibility must include your role or group');
}

export async function worklogVisibilityChoices(client: Pick<PoolClient, 'query'>, actor: Actor, projectId: string) {
  const {rows} = await client.query<{restriction: string; name: string}>(
    `WITH subjects AS MATERIALIZED (SELECT unnest(permission_subjects($1,$2,false)) AS token)
     SELECT s.token AS restriction,r.name FROM subjects s JOIN permission_roles r ON 'role:' || r.id=s.token
     UNION ALL
     SELECT s.token AS restriction,g.name FROM subjects s JOIN permission_groups g ON 'group:' || g.id=s.token
     ORDER BY name,restriction`,
    [actor.id, projectId],
  );
  return rows.map(({restriction, name}) => ({target: visibilityFromRestriction(restriction)!, name}));
}
