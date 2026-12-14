import type {Actor} from '@taskcup/shared';
import {siteDirectoryFilter} from '../../core/guest-access';
import type {IssueConnection} from '../issues';

export function admitsHomeProjects(actor: Actor) {
  return !actor.anonymous && !actor.guest && !actor.readProjectId && !actor.token?.pluginProjectIds;
}

export const homeProjectVisibility = (project: string, actor: string, admin: string) =>
  `(${siteDirectoryFilter(actor)} AND (${admin}::boolean OR NOT ${project}.restricted OR ${project}.owner_id=${actor} OR EXISTS (
    SELECT FROM goal_home_project_access a WHERE a.home_project_id=${project}.id AND a.user_id=${actor}
  )))`;

export async function canReadHomeProject(client: IssueConnection, actor: Actor, id: string) {
  if (!admitsHomeProjects(actor)) return false;
  const {rowCount} = await client.query(
    `SELECT FROM goal_home_projects p WHERE p.id=$3 AND ${homeProjectVisibility('p','$1','$2')}`,
    [actor.id, actor.sysadmin, id],
  );
  return !!rowCount;
}
