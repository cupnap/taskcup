import type {PoolClient} from 'pg';
import {projectRoleHoldersSql} from './access';
import {ApiError} from './errors';
import {demoPeopleFilter, demoSiteDirectoryFilter} from './demo-access';

// Check under the permission-change lock also used when converting an account.
export async function requireProjectRoleRecipient(client: PoolClient, role: string, userId: string) {
  if (role !== 'admin') return;
  if ((await client.query('SELECT FROM policy_guests WHERE user_id=$1', [userId])).rowCount)
    throw new ApiError(409, 'POLICIES_GUEST_ADMIN', 'A guest cannot be a project administrator');
}

export function projectDirectoryPeople(project: string) {
  return `SELECT holder.user_id FROM (${projectRoleHoldersSql(project)}) holder
    WHERE NOT EXISTS (SELECT FROM policy_guests other WHERE other.user_id=holder.user_id AND other.project_id<>${project})
    UNION SELECT user_id FROM policy_guests WHERE project_id=${project}`;
}

export function guestDirectoryFilter(actor: string, person: string) {
  const project = '(SELECT project_id FROM policy_guests WHERE user_id=' + actor + ')';
  return `((NOT EXISTS (SELECT FROM policy_guests WHERE user_id=${actor}) OR ${person} IN (${projectDirectoryPeople(project)}))
    AND ${demoPeopleFilter(actor,person)})`;
}

export function siteDirectoryFilter(actor: string) {
  return `(NOT EXISTS (SELECT 1 FROM policy_guests g WHERE g.user_id=${actor}) AND ${demoSiteDirectoryFilter()})`;
}
