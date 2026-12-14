import type {PoolClient} from 'pg';
import {registeredPerson} from '../../core/selectable-people';

export const localConflictUser = `${registeredPerson('u')} AND u.deletion_at IS NULL AND NOT u.sysadmin AND NOT u.service_account
  AND NOT EXISTS(SELECT FROM directory_sync_users d WHERE d.user_id=u.id)
  AND NOT EXISTS(SELECT FROM sso_identities i WHERE i.user_id=u.id)`;
export const localConflictGroup = `NOT EXISTS(SELECT FROM directory_sync_groups d WHERE d.group_id=g.id)
  AND NOT EXISTS(SELECT FROM sso_group_maps m WHERE m.group_id=g.id)`;
export const matchesConflictUser = (label:string) => `u.email=${label}`;
export const matchesConflictGroup = (label:string) => `(g.name=${label} OR EXISTS(
  SELECT FROM permission_group_aliases a WHERE a.group_id=g.id AND a.name=${label}
))`;

export async function findConflictCandidate(client:PoolClient,kind:'user'|'group',id:string,lock=false,label?:string) {
  const user = kind==='user';
  const query = user
    ? `SELECT u.id,u.name FROM users u WHERE u.id=$1 AND ${localConflictUser}`
    : `SELECT g.id,g.name FROM permission_groups g WHERE g.id=$1 AND ${localConflictGroup}`;
  const match = label===undefined ? '' : ' AND '+(user?matchesConflictUser('$2'):matchesConflictGroup('$2'));
  const {rows:[candidate]} = await client.query<{id:string;name:string}>(query+match+(lock?' FOR UPDATE':''),
    label===undefined?[id]:[id,label]);
  return candidate;
}
