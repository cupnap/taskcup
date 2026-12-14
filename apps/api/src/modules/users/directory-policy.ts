import {Inject, Injectable} from '@nestjs/common';
import type {PoolClient} from 'pg';
import {directoryPolicyPatchSchema, type Actor, type DirectoryPolicy} from '@taskcup/shared';
import {AccessService, Database, parse} from '../../core';
import {lockAccountChanges, requireLiveAccountActor} from './account-state';

const siteAccessRequestPolicy = "coalesce(p.allow_site_access_requests,s.signup<>'closed')";
const columns = `p.inactive_days AS "inactiveDays",p.invitation_mode AS "invitationMode",
  p.email_visibility AS "emailVisibility",p.profile_visibility AS "profileVisibility",
  ${siteAccessRequestPolicy} AS "allowSiteAccessRequests"`;

export async function readSiteAccessRequestPolicy(query: Pick<PoolClient,'query'>, lock = false) {
  const {rows:[policy]} = await query.query<{available: boolean}>(`SELECT ${siteAccessRequestPolicy} AS available
    FROM directory_policy p CROSS JOIN sso_policy s${lock ? ' FOR SHARE OF p,s' : ''}`);
  return policy!;
}

@Injectable()
export class AccountDirectoryPolicy {
  constructor(@Inject(Database) private readonly db: Database, @Inject(AccessService) private readonly access: AccessService) {}

  async get() {
    return (await this.db.pool.query<DirectoryPolicy>(
      `SELECT ${columns} FROM directory_policy p CROSS JOIN sso_policy s`,
    )).rows[0]!;
  }

  patch(actor: Actor, body: unknown) {
    const {inactiveDays, invitationMode, emailVisibility, profileVisibility, allowSiteAccessRequests} =
      parse(directoryPolicyPatchSchema, body);
    return this.db.transaction(async ({client, publish}) => {
      await lockAccountChanges(client, this.access);
      await requireLiveAccountActor(client, this.access, actor, 'admin.users.manage');
      const updated = await client.query<DirectoryPolicy>(`UPDATE directory_policy p SET
        inactive_days=coalesce($1,inactive_days),invitation_mode=coalesce($2,invitation_mode),
        email_visibility=coalesce($3,email_visibility),profile_visibility=coalesce($4,profile_visibility),
        allow_site_access_requests=CASE WHEN $6 THEN $5::boolean ELSE allow_site_access_requests END,
        visibility_changed_at=CASE WHEN ($3 IS NOT NULL AND $3<>email_visibility)
          OR ($4 IS NOT NULL AND $4<>profile_visibility) THEN statement_timestamp() ELSE visibility_changed_at END
        FROM sso_policy s RETURNING ${columns}`,
        [inactiveDays, invitationMode, emailVisibility, profileVisibility, allowSiteAccessRequests, allowSiteAccessRequests !== undefined],
      );
      publish({type: 'identity.directory-policy.changed', payload: {}});
      return updated.rows[0]!;
    });
  }
}
