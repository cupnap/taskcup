import {Inject, Injectable} from '@nestjs/common';
import {randomBytes} from 'node:crypto';
import {appendAudit} from '../../core/audit';
import {lockNotificationState,publishNotificationChange} from '../notifications';
import {inviteDomain,signupAllowed} from './access-policy';
import {socialAccess} from './social';
import {MfaFactors} from '../mfa';
import {SecretStore} from '../secrets';
import {notifyGroupChanges} from './mappings';
import {z} from 'zod';
import {emailSchema, idSchema, nameSchema} from '@taskcup/shared';
import {AccessService, ApiError, Database, parse, tokenHash, type Transaction} from '../../core';
import {finishAccountLogin, hashPassword, type SessionOptions} from '../sessions';

export type Provider = {
  id:string; name:string; protocol:'oidc'|'saml'; config:{
    issuer?:string; clientId?:string; entityId?:string; entryPoint?:string; certificate?:string; spCertificate?:string;
    secondaryCertificate?:string; clockSkewSeconds?:number; groupsAttribute?:string; emailAttribute?:string; nameAttribute?:string;
    googleHostedDomains?:string[]; slackTeamIds?:string[]; slackEnterpriseIds?:string[]; microsoftTenantIds?:string[];
  };
  enabled:boolean; jit:boolean; revision:number;
};
export const providerMissing = () => new ApiError(404,'NOT_FOUND','Identity provider not found');
export const rejected = () => new ApiError(403,'SSO_REJECTED','Sign-in could not be completed');
const claimsSchema = z.object({subject:z.string().min(1).max(512).refine(v=>!v.includes('\0')),email:emailSchema,
  name:nameSchema,groups:z.array(z.string().min(1).max(256).refine(v=>!v.includes('\0'))).max(512),
  hostedDomain:z.string().max(253).optional(),teamId:z.string().max(64).optional(),
  enterpriseId:z.string().max(64).optional(),tenantId:z.string().max(64).optional()});
export type FederationClaims = z.input<typeof claimsSchema>;

@Injectable()
export class Federation {
  // The local account status model requires a hash. Its random preimage never leaves this process.
  private placeholder?:Promise<string>;
  private placeholderHash() {
    return this.placeholder ??= hashPassword(randomBytes(64).toString('base64url'));
  }

  constructor(@Inject(Database) private readonly db:Database, @Inject(AccessService) private readonly access:AccessService,
    @Inject(MfaFactors) private readonly factors:MfaFactors, @Inject(SecretStore) private readonly secrets:SecretStore) {}

  async provider(id:string, protocol:'oidc'|'saml') {
    const {rows:[row]} = await this.db.pool.query<Provider>(
      'SELECT * FROM sso_providers WHERE id=$1 AND protocol=$2 AND enabled',[parse(idSchema,id),protocol]);
    if (!row) throw providerMissing();
    return row;
  }

  async login(provider:Provider, claims:FederationClaims, options:SessionOptions, ipLimit?:ApiError) {
    const {subject,email,name,groups,...organization} = parse(claimsSchema,claims);
    return this.db.transaction(async tx => {
      const {client} = tx;
      const live = await client.query<{domain_only:boolean}>('SELECT domain_only FROM sso_providers WHERE id=$1 AND enabled AND revision=$2 FOR SHARE',
        [provider.id,provider.revision]);
      if (!live.rowCount) throw rejected();
      // Membership and pending-signup triggers record actual changes. A
      // routine sign-in keeps the directory lock without advancing the epoch.
      await this.access.lockPermissionChanges(client, 'exclusive', {trackRowsOnly: true});
      const {rows:[domain]} = await client.query<{provider_id:string|null}>(
        'SELECT provider_id FROM sso_domains WHERE name=$1 AND verified_at IS NOT NULL FOR SHARE',[email.split('@')[1]]);
      if ((live.rows[0]?.domain_only || domain?.provider_id) && domain?.provider_id !== provider.id) throw rejected();
      const {rows:[binding]} = await client.query<{user_id:string}>(
        'SELECT user_id FROM sso_identities WHERE provider_id=$1 AND subject=$2',[provider.id,subject]);
      const {rows:[account]} = await client.query<{id:string;active:boolean;service_account:boolean;email:string;status:string;sysadmin:boolean}>(
        'SELECT id,email,active,service_account,status,sysadmin FROM users WHERE '+(binding?'id=$1':'email=$1')+' FOR UPDATE',
        [binding?.user_id ?? email]);
      if (binding && binding.user_id !== account?.id) throw rejected();
      const managed = domain?.provider_id === provider.id;
      const {social,allowed,provision} = socialAccess(provider.config,organization,managed);
      if (!allowed) throw rejected();
      const pending = account?.status==='invited' && !!(await client.query(
        'SELECT 1 FROM sso_signup_pending WHERE user_id=$1',[account.id])).rowCount;
      const verifiedSocialLink = social && account && (pending || !!(await client.query(
        'SELECT 1 FROM mail_verified_addresses WHERE user_id=$1 AND email=$2',[account.id,email])).rowCount);
      if (account && (!account.active || account.service_account || account.email !== email ||
        (!binding && !managed && !verifiedSocialLink))) throw rejected();
      if (ipLimit && !(account?.sysadmin && account.status==='active')) throw ipLimit;
      const activate = account?.status==='invited';
      let userId = account?.id;
      if (!userId || activate) {
        if (!provider.jit || (activate && !managed && !pending) || (activate && !managed && !social)) throw rejected();
        if (!managed) {
          await signupAllowed(client,email);
          await inviteDomain(client,email);
        }
        if (!provision) throw rejected();
      }
      if (activate && account) {
        await client.query('UPDATE users SET password_hash=$2,name=CASE WHEN $3 THEN $4 ELSE name END WHERE id=$1',
          [account.id,await this.placeholderHash(),pending,name]);
        await client.query('SELECT apply_pending_invitation_groups($1)', [account.id]);
        await client.query('DELETE FROM account_links WHERE user_id=$1',[account.id]);
        await client.query('DELETE FROM sso_signup_pending WHERE user_id=$1',[account.id]);
        await client.query('DELETE FROM mail_verification_challenges WHERE user_id=$1',[account.id]);
        tx.publish({type:'sso.account.provisioned',payload:{providerId:provider.id,userId:account.id}});
      }
      if (!userId) {
        const password = await this.placeholderHash();
        userId = (await client.query<{id:string}>(
          'INSERT INTO users(email,name,password_hash) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id',
          [email,name,password])).rows[0]?.id;
        if (!userId) throw rejected();
        tx.publish({type:'sso.account.provisioned',payload:{providerId:provider.id,userId}});
      }
      if (!account || activate) await client.query('SELECT directory_add_default_groups($1)', [userId]);
      if (!binding && !(await client.query(
        'INSERT INTO sso_identities(provider_id,subject,user_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
        [provider.id,subject,userId])).rowCount) throw rejected();
      if (managed || social) await client.query(`INSERT INTO mail_verified_addresses(user_id,email) VALUES($1,$2)
        ON CONFLICT(user_id) DO UPDATE SET email=excluded.email,verified_at=statement_timestamp()
        WHERE mail_verified_addresses.email<>excluded.email`,[userId,email]);
      await this.assertProviderAllowed(tx,provider.id,email,userId);
      await this.groups(tx,provider.id,userId,groups);
      await this.assertProviderAllowed(tx,provider.id,email,userId);
      const step = await this.factors.beginPasswordFactor(tx,userId,options);
      if (step) {
        const handoff = randomBytes(32).toString('hex');
        const reference = tokenHash(handoff);
        const ticketHash = tokenHash(step.ticket);
        await client.query('UPDATE mfa_factor_challenges SET sso_provider_id=$2,sso_revision=$3 WHERE token_hash=$1',
          [ticketHash,provider.id,provider.revision]);
        await client.query('INSERT INTO sso_factor_handoffs(token_hash,ticket_hash) VALUES($1,$2)',[reference,ticketHash]);
        await this.secrets.put(client,{namespace:'sso-factor',reference},JSON.stringify(step));
        return {handoff};
      }
      const result = await finishAccountLogin(tx,userId,{...options,federatedProviderId:provider.id});
      if (!('session' in result)) throw rejected();
      return {session:result.session};
    });
  }

  private async assertProviderAllowed(tx:Transaction,providerId:string,email:string,userId:string) {
    const {rows:[policy]} = await tx.client.query<{allowed:boolean}>('SELECT sso_provider_allowed($1,$2,$3) AS allowed',
      [providerId,email,userId]);
    if (!policy?.allowed) throw new ApiError(403,'SSO_REQUIRED','Sign in with an identity provider allowed by your policy');
  }

  private async groups(tx:Transaction, providerId:string, userId:string, groups:string[]) {
    const {client} = tx;
    const {rows:added} = await client.query<{group_id:string}>(`
      WITH added AS (INSERT INTO permission_group_members(group_id,user_id)
        SELECT group_id,$2 FROM sso_group_maps WHERE provider_id=$1 AND attribute=ANY($3::text[])
        ON CONFLICT DO NOTHING RETURNING group_id,user_id)
      INSERT INTO sso_synced_members SELECT $1,group_id,user_id FROM added RETURNING group_id`,[providerId,userId,groups]);
    await notifyGroupChanges(tx,this.access,added.map(row=>row.group_id),false);
    await client.query(`DELETE FROM sso_group_conflicts c USING sso_group_maps g
      WHERE c.user_id=$2 AND c.group_id=g.group_id AND g.provider_id=$1 AND g.attribute=ANY($3::text[])`,[providerId,userId,groups]);
    const {rows:withdrawals} = await client.query<{group_id:string}>(`
      SELECT s.group_id FROM sso_synced_members s
      WHERE s.user_id=$2 AND s.provider_id=$1 AND NOT EXISTS
      (SELECT FROM sso_group_maps g WHERE g.provider_id=$1 AND g.group_id=s.group_id AND g.attribute=ANY($3::text[]))
      ORDER BY s.group_id`,[providerId,userId,groups]);
    for (const {group_id:groupId} of withdrawals) {
      await client.query('SAVEPOINT sso_withdraw_group');
      try {
        await client.query('DELETE FROM permission_group_members WHERE user_id=$1 AND group_id=$2',[userId,groupId]);
        await notifyGroupChanges(tx,this.access,[groupId],true);
      } catch (error) {
        if (!(error instanceof ApiError) || error.getStatus()!==409) throw error;
        await client.query('ROLLBACK TO SAVEPOINT sso_withdraw_group');
        await this.recordGroupConflict(tx,providerId,userId,groupId);
      }
      await client.query('RELEASE SAVEPOINT sso_withdraw_group');
    }
  }

  private async recordGroupConflict(tx:Transaction,providerId:string,userId:string,groupId:string) {
    const {client} = tx;
    const conflict = await client.query(`INSERT INTO sso_group_conflicts(group_id,user_id) VALUES($1,$2)
      ON CONFLICT DO NOTHING`,[groupId,userId]);
    if (!conflict.rowCount) return;
    await appendAudit(client,{id:groupId},{action:'sso.manage',via:'system',actorId:null,credentialId:null,projectId:null,
      objectId:groupId,ip:null,userAgent:'other',details:{method:'SYNC',route:'sso/group-sync/conflict'}});
    tx.publish({type:'sso.group-sync.conflict',payload:{providerId,groupId,userId}});
    const {rows} = await client.query<{id:string;sysadmin:boolean}>(
      "SELECT id,sysadmin FROM users WHERE status='active' AND NOT service_account AND (sysadmin OR id=$1)",[userId]);
    const recipients:string[] = [];
    for (const person of rows) {
      if (person.id===userId || await this.access.can({...person,sessionId:''},'sso.manage',{},client,'read'))
        recipients.push(person.id);
    }
    await lockNotificationState(tx,recipients);
    await client.query(`WITH added AS (
      INSERT INTO notifications(user_id,system_notice,first_event_at,last_event_at)
      SELECT user_id,'sso.group-sync.conflict',statement_timestamp(),statement_timestamp()
      FROM notification_state WHERE user_id=ANY($1::uuid[]) RETURNING user_id
    ) UPDATE notification_state n SET unread_count=unread_count+1 FROM added a WHERE n.user_id=a.user_id`,[recipients]);
    publishNotificationChange(tx,recipients);
  }
}

export {finishFederationResponse} from '../sessions';
