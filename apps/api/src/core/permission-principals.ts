import {registeredPerson} from './selectable-people';
import { permissionPrincipalSchema } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { ApiError, parse } from './errors';

export async function validatePrincipals(
  query: Pick<PoolClient, 'query'>,
  principals: string[],
  levelsOnly = false,
) {
  const subjects = [...new Set(principals)];
  for (const token of subjects) {
    parse(permissionPrincipalSchema, token);
    if (levelsOnly && !token.includes(':'))
      throw new ApiError(
        400,
        'INVALID_INPUT',
        'Security levels accept roles, groups and users',
      );
  }
  const { rows } = await query.query(
    `SELECT subject FROM unnest($1::text[]) subject WHERE
       CASE split_part(subject,':',1)
       WHEN 'user' THEN NOT EXISTS (SELECT 1 FROM users WHERE id=split_part(subject,':',2)::uuid AND ${registeredPerson('users')})
       WHEN 'group' THEN NOT EXISTS (SELECT 1 FROM permission_groups WHERE id=split_part(subject,':',2)::uuid)
       WHEN 'role' THEN NOT EXISTS (SELECT 1 FROM permission_roles WHERE id=split_part(subject,':',2))
       ELSE false END LIMIT 1`,
    [subjects],
  );
  if (rows.length)
    throw new ApiError(404, 'NOT_FOUND', 'Grant recipient not found');
}

export async function requireWritableDirectoryGroup(query: Pick<PoolClient, 'query'>, groupId: string) {
  const {rowCount} = await query.query(`SELECT FROM directory_sync_groups WHERE group_id=$1
    UNION ALL SELECT FROM sso_group_maps WHERE group_id=$1`,[groupId]);
  if (rowCount) throw new ApiError(409,'DIRECTORY_READ_ONLY','This group is managed by its directory');
}
