import {Inject, Injectable} from '@nestjs/common';
import {AccessService, ApiError, Database} from '../../core';
import {appendAudit} from '../../core/audit';
import {Retention} from '../../core/retention';
import {lockAccountChanges, revokeAccountAccess} from './account-state';
import type {PoolClient} from 'pg';

const cutoff = `statement_timestamp()-p.inactive_days*interval '24 hours'`;
const overdue = `u.activity_started_at < ${cutoff} AND
  coalesce(directory_last_activity(u.id,u.last_login_at),u.activity_started_at) < ${cutoff}`;
const batchSize = 25;

const personalTables = [
  'account_devices', 'account_password_history', 'api_tokens', 'directory_sync_users', 'directory_account_activity', 'directory_group_administrators',
  'mail_delivery', 'mail_preferences', 'mail_verified_addresses', 'mail_verification_challenges',
  'mfa_passkeys', 'mfa_recovery_codes', 'mfa_totp', 'notification_state',
  'permission_assignments', 'permission_group_members', 'policy_guests', 'sso_identities', 'sso_signup_pending',
  'user_properties', 'query_filter_preferences',
] as const;

async function audit(client: PoolClient, id: string, route: string) {
  await appendAudit(client, {id}, {
    actorId: null, via: 'system', credentialId: null, projectId: null, objectId: id,
    action: 'admin.users.manage', ip: '', userAgent: 'other', details: {method: 'SYSTEM', route},
  });
}

@Injectable()
export class ManagedAccountRetention extends Retention {
  constructor(@Inject(Database) private readonly db: Database, @Inject(AccessService) private readonly access: AccessService) {super();}

  async purge() {
    const {rows: expirations} = await this.db.pool.query<{id: string}>(
      'SELECT id FROM users WHERE deletion_at<=clock_timestamp() ORDER BY deletion_at,id LIMIT $1', [batchSize],
    );
    for (const {id} of expirations) await this.erase(id);
    const {rows: inactive} = await this.db.pool.query<{id: string}>(
      `SELECT u.id FROM directory_policy p CROSS JOIN users u WHERE p.inactive_days>0 AND u.status='active'
        AND NOT u.sysadmin AND NOT u.service_account AND NOT u.anonymous_author AND directory_product_allowed(u)
        AND NOT EXISTS(SELECT FROM directory_sync_users WHERE user_id=u.id)
        AND ${overdue}
        ORDER BY u.activity_started_at,u.id LIMIT $1`, [batchSize],
    );
    for (const {id} of inactive) await this.deactivate(id);
    return expirations.length === batchSize || inactive.length === batchSize ? 1000 : expirations.length + inactive.length;
  }

  private async erase(id: string) {
    await this.db.transaction(async tx => {
      const {client} = tx;
      await lockAccountChanges(client, this.access);
      const due = await client.query('SELECT 1 FROM users WHERE id=$1 AND deletion_at<=clock_timestamp() FOR UPDATE', [id]);
      if (!due.rowCount) return;
      await revokeAccountAccess(tx, id);
      await client.query(`UPDATE users SET name='Former user',email='deleted:'||id||'@deleted.invalid',
        password_hash=NULL,language='ru',theme='system',time_zone=NULL,regional_formats=NULL,regional_formats_version=1,
        keyboard_shortcuts=true,increased_contrast=false,keyboard_shortcuts_set=false,increased_contrast_set=false,
        job_title='',avatar_data=NULL,active=false,sysadmin=false,
        profile_visibility='private',email_visibility='hidden',last_login_at=NULL,sso_recovery_until=NULL,
        password_renewal_required=false,deletion_at=NULL,deletion_restore_active=NULL,deleted_at=clock_timestamp()
        WHERE id=$1`, [id]);

      // Keep the user ID for issue authorship and history while removing account credentials and profile data.
      for (const table of personalTables)
        await client.query(`DELETE FROM ${table} WHERE ${table === 'api_tokens' ? 'owner_id' : 'user_id'}=$1`, [id]);
      await client.query("UPDATE audit_entries SET ip=NULL,user_agent='other',object_name=NULL WHERE actor_id=$1", [id]);
      await audit(client, id, '/system/directory/erase');
      tx.publish({type: 'identity.account.changed', payload: {userId: id, operation: 'deleted'}});
    });
  }

  private async deactivate(id: string) {
    try {
      await this.db.transaction(async tx => {
        const {client} = tx;
        await lockAccountChanges(client, this.access);
        const locked = await client.query(`SELECT 1 FROM users WHERE id=$1 AND status='active'
          AND NOT sysadmin AND NOT service_account AND NOT anonymous_author
          AND NOT EXISTS(SELECT FROM directory_sync_users WHERE user_id=users.id) FOR UPDATE`, [id]);
        if (!locked.rowCount) return;
        // A request updating a credential's activity either commits before this check or sees its revoked credential.
        await client.query('SELECT 1 FROM sessions WHERE user_id=$1 FOR UPDATE', [id]);
        await client.query('SELECT 1 FROM api_tokens WHERE owner_id=$1 FOR UPDATE', [id]);
        const expired = await client.query(`SELECT 1 FROM directory_policy p CROSS JOIN users u
          WHERE u.id=$1 AND p.inactive_days>0 AND directory_product_allowed(u) AND ${overdue}`, [id]);
        if (!expired.rowCount) return;
        const managed = await this.access.managedProjects(client, id);
        await client.query('UPDATE users SET active=false WHERE id=$1', [id]);
        await this.access.assertManagers(client, managed);
        await revokeAccountAccess(tx, id);
        await audit(client, id, '/system/directory/deactivate-inactive');
        tx.publish({type: 'identity.account.changed', payload: {userId: id, operation: 'auto-deactivated'}});
      });
    } catch (error: unknown) {
      if (!(error instanceof ApiError) || error.getStatus() !== 409) throw error;
      // Preserve the sole manager and give the next candidates a turn.
      await this.db.pool.query('UPDATE users SET activity_started_at=clock_timestamp() WHERE id=$1 AND active', [id]);
    }
  }
}
