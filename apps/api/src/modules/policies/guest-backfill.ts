import {registerBackfill} from '../../core';
import {legacyGuestAdminBackfill} from '../../core/legacy-guest-admin';

registerBackfill({
  name: legacyGuestAdminBackfill,
  touches: ['policy_guests', 'project_members', 'permission_assignments', 'audit_entries'],
  portion: 50,
  async fill(client, after, size) {
    const {rows} = await client.query<{user_id: string}>(
      `SELECT user_id FROM policy_guests
       WHERE user_id>=coalesce($1::uuid,'00000000-0000-0000-0000-000000000000')
         AND user_id IS DISTINCT FROM $1 AND legacy_admin_cleanup
       ORDER BY user_id LIMIT $2 FOR UPDATE`,
      [after, size],
    );
    if (rows.length) await client.query(
      'SELECT policy_cleanup_legacy_guest_admin(person) FROM unnest($1::uuid[]) AS person',
      [rows.map(({user_id}) => user_id)],
    );
    return {lastId: rows.at(-1)?.user_id ?? null, count: rows.length};
  },
});
