import type {PoolClient} from 'pg';
import type {Action, Actor, Scope, User} from '@taskcup/shared';
import {ApiError, holdsDirectoryAdministration, type AccessService, type Transaction} from '../../core';
import {registeredPerson} from '../../core/selectable-people';
import {accountSessionProof, revokeSessions} from '../sessions';

export const publicColumns =
  `id,email,name,active,status,service_account AS "serviceAccount",sysadmin,
  localization_user_language(coalesce(language_preference,language),language_inherited) AS language,theme,
  coalesce(time_zone,admin_site_setting_text('timeZone')) AS "timeZone",
  time_zone IS NULL AS "timeZoneInherited",job_title AS "jobTitle",
  email_visibility AS "emailVisibility",profile_visibility AS "profileVisibility",
  keyboard_shortcuts AS "keyboardShortcuts",increased_contrast AS "increasedContrast"`;
export const profileColumns = `${publicColumns},language_inherited AS "languageInherited",regional_formats AS "regionalFormats",
  regional_formats_version AS "regionalFormatsVersion"`;
export const adminColumns = `${publicColumns},deletion_at AS "deletionAt",
  last_login_at AS "lastLoginAt",directory_last_activity(id,last_login_at) AS "lastActiveAt"`;
export const notFound = () => new ApiError(404, 'NOT_FOUND', 'User not found');
export const adminMutationLock = 85101121;

type LockedAccount = User & {deleteDue: boolean; administrator: boolean};

export async function lockAccountChanges(client: PoolClient, access: AccessService) {
  // Match bootstrap and system administrator changes before taking a user lock.
  await client.query('SELECT pg_advisory_xact_lock($1)', [adminMutationLock]);
  await access.lockPermissionChanges(client);
}

export async function lockRegisteredAccount(client: PoolClient, id: string) {
  const {rows: [person]} = await client.query<LockedAccount>(
    `SELECT ${adminColumns},coalesce(deletion_at<=clock_timestamp(),false) AS "deleteDue",
      ${holdsDirectoryAdministration('users')} AS administrator
    FROM users WHERE id=$1 AND ${registeredPerson('users')} FOR UPDATE`,
    [id],
  );
  if (!person) throw notFound();
  return person;
}

export async function requireLiveAccountActor(client: PoolClient, access: AccessService, actor: Actor, action: Action, scope: Scope = {}) {
  const {rows: [current]} = await client.query<{sysadmin: boolean; guest: boolean}>(`
    SELECT u.sysadmin,EXISTS(SELECT 1 FROM policy_guests WHERE user_id=u.id) AS guest FROM users u
    WHERE u.id=$1 AND u.active AND ${registeredPerson('u')} AND directory_product_allowed(u) FOR NO KEY UPDATE`, [actor.id],
  );
  if (!current) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in required');
  const live = actor.token
    ? (await client.query(`SELECT 1 FROM api_tokens
        WHERE id=$1 AND owner_id=$2 AND revoked_at IS NULL AND expires_at>clock_timestamp()
          AND ($3 OR sso_personal_tokens_allowed(owner_id)) FOR SHARE`, [actor.token.id, actor.id,actor.token.serviceAccount])).rowCount
    : await accountSessionProof(client, actor);
  if (!live) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in required');
  const verified = {...actor, sysadmin: actor.sysadmin && current.sysadmin, guest: actor.guest || current.guest};
  if (!await access.can(verified, action, scope, client, 'write'))
    throw new ApiError(403, 'FORBIDDEN', 'Permission denied');
  await access.verifyAdminAction(verified, action, {client, activity: false});
  return verified;
}

export async function assertOtherSystemAdministrator(client: PoolClient, current: User) {
  if (!current.sysadmin || !current.active) return;
  const other = await client.query(
    'SELECT 1 FROM users WHERE active AND sysadmin AND password_hash IS NOT NULL AND id<>$1 LIMIT 1',
    [current.id],
  );
  if (!other.rowCount)
    throw new ApiError(409, 'LAST_ADMIN', 'At least one active administrator is required');
}

export async function revokeAccountAccess(tx: Transaction, id: string) {
  await revokeSessions(tx, id);
  await tx.client.query('UPDATE api_tokens SET revoked_at=statement_timestamp() WHERE owner_id=$1 AND revoked_at IS NULL', [id]);
  await tx.client.query('DELETE FROM account_links WHERE user_id=$1', [id]);
  await tx.client.query('DELETE FROM mfa_factor_challenges WHERE user_id=$1', [id]);
}
