import type {PoolClient} from 'pg';
import {backfillReady} from './backfill-readiness';

export const legacyGuestAdminBackfill = 'policies.guest_admin_roles';

function pendingLegacyGuest(user: string) {
  return `${user} IN (SELECT user_id FROM policy_guests WHERE legacy_admin_cleanup)`;
}

export function guestMemberRole(role: string, user: string) {
  return backfillReady(legacyGuestAdminBackfill) ? role
    : `CASE WHEN ${role}='admin' AND ${pendingLegacyGuest(user)} THEN 'viewer' ELSE ${role} END`;
}

export function retainedRoleAssignment(assignment: string) {
  return backfillReady(legacyGuestAdminBackfill) ? 'TRUE'
    : `(${assignment}.role_id<>'admin' OR (${pendingLegacyGuest(assignment + '.user_id')}) IS NOT TRUE)`;
}

// Guest permissions are masked by permission_subjects. Finish the cleanup
// before changing a pending guest or overwriting one of its direct grants.
export async function cleanupLegacyGuestAdmin(client: PoolClient, person: string) {
  if (!backfillReady(legacyGuestAdminBackfill)) await client.query('SELECT policy_cleanup_legacy_guest_admin($1)', [person]);
}
