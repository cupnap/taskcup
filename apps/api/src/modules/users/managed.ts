import {Inject, Injectable} from '@nestjs/common';
import {idSchema, managedProfilePatchSchema, type Actor} from '@taskcup/shared';
import {AccessService, ApiError, Database, parse} from '../../core';
import {registeredPerson} from '../../core/selectable-people';
import {
  adminColumns, assertOtherSystemAdministrator, lockAccountChanges, lockRegisteredAccount, notFound, requireLiveAccountActor, revokeAccountAccess,
} from './account-state';

const lifecycleConflict = () => new ApiError(409, 'CONFLICT', 'The account has a pending deletion');

@Injectable()
export class ManagedAccounts {
  constructor(@Inject(Database) private readonly db: Database, @Inject(AccessService) private readonly access: AccessService) {}

  async get(id: string) {
    parse(idSchema, id);
    const {rows: [person]} = await this.db.pool.query(
      `SELECT ${adminColumns} FROM users WHERE id=$1 AND ${registeredPerson('users')}`, [id],
    );
    if (!person) throw notFound();
    return person;
  }

  async profile(actor: Actor, id: string, body: unknown) {
    parse(idSchema, id);
    const {name, email} = parse(managedProfilePatchSchema, body);
    return this.db.transaction(async tx => {
      await lockAccountChanges(tx.client, this.access);
      await requireLiveAccountActor(tx.client, this.access, actor, 'admin.users.manage');
      const current = await lockRegisteredAccount(tx.client, id);
      if (current.serviceAccount) throw notFound();
      if (current.deletionAt) throw lifecycleConflict();
      if ((await tx.client.query('SELECT FROM directory_sync_users WHERE user_id=$1',[id])).rowCount)
        throw new ApiError(409,'DIRECTORY_READ_ONLY','This account is managed by its directory');
      const emailChanged = email !== undefined && email !== current.email;
      if (emailChanged && (await tx.client.query('SELECT 1 FROM sso_identities WHERE user_id=$1', [id])).rowCount)
        throw new ApiError(409, 'CONFLICT', 'Update a federated email address in its identity provider');

      // The unique constraint arbitrates concurrent edits, registrations and invitations.
      const updated = await tx.client.query(
        `UPDATE users SET name=coalesce($2,name),email=coalesce($3,email) WHERE id=$1 RETURNING ${adminColumns}`,
        [id, name, email],
      );
      if (emailChanged) {
        await revokeAccountAccess(tx, id);
        await tx.client.query('DELETE FROM mail_verified_addresses WHERE user_id=$1', [id]);
        await tx.client.query('DELETE FROM mail_verification_challenges WHERE user_id=$1', [id]);
        await tx.client.query("DELETE FROM mail_delivery WHERE user_id=$1 AND state IN ('queued','retry','preparing')", [id]);
      }
      tx.publish({type: 'identity.account.changed', payload: {userId: id, operation: 'profile-updated'}});
      return updated.rows[0]!;
    }).catch((error: unknown) => {
      if (error && typeof error === 'object' && 'constraint' in error && error.constraint === 'users_email_key')
        throw new ApiError(409, 'EMAIL_IN_USE', 'Email is already registered');
      throw error;
    });
  }

  async scheduleDeletion(actor: Actor, id: string) {
    parse(idSchema, id);
    return this.db.transaction(async tx => {
      const {client} = tx;
      await lockAccountChanges(client, this.access);
      await requireLiveAccountActor(client, this.access, actor, 'admin.users.manage');
      const current = await lockRegisteredAccount(client, id);
      if (current.serviceAccount) throw notFound();
      if (current.deletionAt) return {deletionAt: current.deletionAt};
      await assertOtherSystemAdministrator(client, current);
      if ((await client.query('SELECT 1 FROM projects WHERE lead_id=$1 LIMIT 1', [id])).rowCount)
        throw new ApiError(409, 'CONFLICT', 'Transfer project leadership before deleting this account');
      const managed = await this.access.managedProjects(client, id);
      const {rows: [person]} = await client.query<{deletionAt: Date}>(
        `UPDATE users SET active=false,deletion_restore_active=active,deletion_at=clock_timestamp()+interval '14 days'
          WHERE id=$1 RETURNING deletion_at AS "deletionAt"`, [id],
      );
      await this.access.assertManagers(client, managed);
      await revokeAccountAccess(tx, id);
      tx.publish({type: 'identity.account.changed', payload: {userId: id, operation: 'deletion-scheduled'}});
      return person!;
    });
  }

  async cancelDeletion(actor: Actor, id: string) {
    parse(idSchema, id);
    return this.db.transaction(async tx => {
      const {client} = tx;
      await lockAccountChanges(client, this.access);
      await requireLiveAccountActor(client, this.access, actor, 'admin.users.manage');
      const current = await lockRegisteredAccount(client, id);
      if (!current.deletionAt) throw notFound();
      if (current.deleteDue) throw new ApiError(409, 'CONFLICT', 'The deletion grace period has expired');
      await client.query(
        'UPDATE users SET active=deletion_restore_active,deletion_at=NULL,deletion_restore_active=NULL,activity_started_at=now() WHERE id=$1', [id],
      );
      tx.publish({type: 'identity.account.changed', payload: {userId: id, operation: 'deletion-cancelled'}});
    });
  }
}
