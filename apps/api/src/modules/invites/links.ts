import {Inject, Injectable} from '@nestjs/common';
import {randomBytes} from 'node:crypto';
import type {PoolClient} from 'pg';
import {
  acceptSchema, directoryInviteSchema, idSchema, invitationImportSchema, inviteSchema,
  type Actor, type InvitationImportResult, type InvitationResult, type LinkResult,
} from '@taskcup/shared';
import {AccessService, ApiError, Database, parse, tokenHash, type Transaction} from '../../core';
import {siteBaseUrl} from '../../core/site-settings';
import {registeredPerson} from '../../core/selectable-people';
import {MailSettings, prepareInvitationMail} from '../mail';
import {installPassword, revokeSessions} from '../sessions';
import {inviteDomain} from '../sso';
import {notFound, requireLiveAccountActor} from '../users';
import {invitationRows} from './csv';

type Purpose = 'invite' | 'reset';
const emailInUse = () => new ApiError(409, 'EMAIL_IN_USE', 'Email is already registered');
const invalidLink = () => new ApiError(404, 'LINK_INVALID', 'Link is invalid or expired');

async function issueLink(
  client: PoolClient, userId: string, purpose: Purpose, mail?: {id:string; secret:string},
) {
  const secret = mail?.secret ?? randomBytes(32).toString('hex');
  const digest = tokenHash(secret);
  const hours = purpose === 'invite' ? 168 : 1;
  const {rows: [result]} = await client.query<{expires_at: Date}>(`
    INSERT INTO account_links (user_id,purpose,token_hash,expires_at,mail_delivery_id)
    VALUES ($1,$2,$3,now()+$4*interval '1 hour',$5) ON CONFLICT (user_id,purpose)
    DO UPDATE SET token_hash=excluded.token_hash,expires_at=excluded.expires_at,mail_delivery_id=excluded.mail_delivery_id
    RETURNING expires_at`,
    [userId, purpose, digest, hours, mail?.id ?? null],
  );
  const expiresAt = result!.expires_at.toISOString();
  if (mail) return {digest,result:{userId,expiresAt,delivery:'email'} as const};
  const url = new URL('/'+purpose,await siteBaseUrl(client));
  url.searchParams.set('token', secret);
  return {digest,result:{userId,url:url.toString(),expiresAt}};
}

function publishInvitations(tx: Transaction, count: number, jobs: string[]) {
  if (count) tx.publish({type:'access-requests.invited',payload:{count,...(jobs.length && {deliveryIds:jobs})}});
}

@Injectable()
export class AccountLinks {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(MailSettings) private readonly mailSettings: MailSettings,
  ) {}

  private async mailKey(client: PoolClient) {
    await this.mailSettings.ensureEnabled(client);
    const key = await this.mailSettings.signingKey(client);
    if (!key) throw new ApiError(409,'MAIL_DISABLED','Outgoing mail is disabled');
    return key;
  }

  private async canSelectGroups(actor: Actor, client: PoolClient, groupIds: readonly string[], link = false) {
    const reviewer = await requireLiveAccountActor(client,this.access,actor,'permission-directory.users.admin');
    if (link && reviewer.token) throw new ApiError(403,'FORBIDDEN','A session is required to copy invitation links');
    if (!groupIds.length && !link) return;
    if (!(await this.access.can(reviewer,'admin.users.manage',{},client,'write')))
      throw new ApiError(403,'FORBIDDEN','Only system administrators can assign groups or copy invitation links');
    if (!groupIds.length) return;
    const groups = await client.query(`SELECT g.id FROM permission_groups g WHERE id=ANY($1::uuid[])
      AND NOT EXISTS(SELECT FROM directory_sync_groups WHERE group_id=g.id)
      AND NOT EXISTS(SELECT FROM sso_group_maps WHERE group_id=g.id) FOR KEY SHARE`,[groupIds]);
    if (groups.rowCount !== groupIds.length) throw new ApiError(404,'NOT_FOUND','Invitation group not found');
  }

  async invite(actor: Actor, body: unknown): Promise<InvitationResult> {
    const {name,email,groupIds = [],delivery} = parse(directoryInviteSchema,body);
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client);
      await this.canSelectGroups(actor,client,groupIds,delivery !== 'email');
      const key = delivery === 'email' ? await this.mailKey(client) : null;
      const {result, job} = await this.create(client,{email,name,groupIds},key);
      publishInvitations(tx,1,job ? [job] : []);
      return result;
    });
  }

  async importPending(tx:Transaction,actor:Actor,input:{email:string;name:string}) {
    const {client} = tx;
    await this.access.lockPermissionChanges(client);
    const reviewer = await requireLiveAccountActor(client,this.access,actor,'permission-directory.users.admin');
    if (!await this.access.can(reviewer,'admin.users.manage',{},client,'write'))
      throw new ApiError(403,'FORBIDDEN','Permission denied');
    if ((await client.query('SELECT 1 FROM users WHERE email=$1',[input.email])).rowCount) return;
    await this.create(client,{...input,groupIds:[]},null);
    publishInvitations(tx,1,[]);
  }

  async import(actor: Actor, body: unknown): Promise<InvitationImportResult> {
    const {csv,groupIds = []} = parse(invitationImportSchema,body);
    const rows = invitationRows(csv);
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client);
      await this.canSelectGroups(actor,client,groupIds);
      const key = await this.mailKey(client);
      const jobs: string[] = [];
      const errors: InvitationImportResult['errors'] = [];
      for (const {row,input} of rows) {
        const person = inviteSchema.safeParse(input);
        if (!person.success) {
          errors.push({row,code:'INVALID_INPUT'});
          continue;
        }
        try {
          const {job} = await this.create(client,{...person.data,groupIds},key);
          jobs.push(job!);
        } catch (error: unknown) {
          const code = knownInvitationConflict(error);
          if (!code) throw error;
          errors.push({row,code});
        }
      }
      publishInvitations(tx,jobs.length,jobs);
      return {invited:jobs.length,errors};
    });
  }

  /** The request workflow holds the permission-change lock and grants only default access. */
  async emailInvite(tx: Transaction, input: {email:string; name:string}, hideConflicts = false) {
    const key = await this.mailKey(tx.client);
    try {
      const {job} = await this.create(tx.client,{...input,groupIds:[]},key);
      publishInvitations(tx,1,[job!]);
    } catch (error: unknown) {
      if (!hideConflicts || !knownInvitationConflict(error)) throw error;
    }
  }

  private async create(client: PoolClient, {email,name,groupIds}: {email:string;name:string;groupIds:string[]}, key: string|null) {
    await inviteDomain(client,email);
    const {rows: [newUser]} = await client.query<{id:string}>(
      'INSERT INTO users(name,email) VALUES ($1,$2) ON CONFLICT(email) DO NOTHING RETURNING id', [name,email]);
    let id = newUser?.id;
    if (!id) {
      const {rows: [pending]} = await client.query<{id:string}>(
        "SELECT id FROM users WHERE email=$1 AND status='invited' AND NOT anonymous_author FOR UPDATE", [email]);
      id = pending?.id;
      if (!id || (await client.query(
        "SELECT 1 FROM account_links WHERE user_id=$1 AND purpose='invite' AND expires_at>clock_timestamp()", [id],
      )).rowCount) throw emailInUse();
      await client.query('UPDATE users SET name=$2 WHERE id=$1',[id,name]);
      if ((await client.query('DELETE FROM sso_signup_pending WHERE user_id=$1',[id])).rowCount)
        await client.query('DELETE FROM mail_verification_challenges WHERE user_id=$1',[id]);
    }
    const mail = key ? await prepareInvitationMail(client,id,key) : undefined;
    const {digest,result} = await issueLink(client,id,'invite',mail);
    // Reinviting by address chooses a fresh group set. An explicit reissue retains it.
    await client.query('DELETE FROM invitation_groups WHERE token_hash=$1',[digest]);
    if (groupIds.length) await client.query(`
      INSERT INTO invitation_groups(token_hash,group_id) SELECT $1,id FROM unnest($2::uuid[]) groups(id)`,[digest,groupIds]);
    return {job:mail?.id,result};
  }

  private async lockInvite(client: PoolClient, id: string) {
    const {rows:[pending]} = await client.query<{email:string}>(
      `SELECT email FROM users WHERE id=$1 AND status='invited' AND ${registeredPerson('users')} FOR UPDATE`,[id]);
    if (!pending) throw notFound();
    return pending;
  }

  async reissue(actor: Actor, id: string, delivery?: 'link'|'email'): Promise<InvitationResult> {
    parse(idSchema,id);
    return this.db.transaction(async tx => {
      await this.access.lockPermissionChanges(tx.client);
      await requireLiveAccountActor(tx.client,this.access,actor,'admin.users.manage');
      const pending = await this.lockInvite(tx.client,id);
      await inviteDomain(tx.client,pending.email);
      const mail = delivery === 'email' ? await prepareInvitationMail(tx.client,id,await this.mailKey(tx.client)) : undefined;
      const {result} = await issueLink(tx.client,id,'invite',mail);
      publishInvitations(tx,1,mail ? [mail.id] : []);
      return result;
    });
  }

  async revoke(actor: Actor, id: string) {
    parse(idSchema,id);
    await this.db.transaction(async ({client}) => {
      await this.access.lockPermissionChanges(client);
      await requireLiveAccountActor(client,this.access,actor,'admin.users.manage');
      await this.lockInvite(client,id);
      await client.query("DELETE FROM account_links WHERE user_id=$1 AND purpose='invite'",[id]);
    });
  }

  async reset(actor: Actor, id: string) {
    parse(idSchema,id);
    return this.db.transaction(async ({client}) => {
      await this.access.lockPermissionChanges(client);
      await requireLiveAccountActor(client,this.access,actor,'admin.users.manage');
      if (!(await client.query("SELECT 1 FROM users WHERE id=$1 AND status='active' AND NOT service_account FOR UPDATE",[id])).rowCount)
        throw notFound();
      if ((await client.query('SELECT FROM directory_sync_users WHERE user_id=$1',[id])).rowCount)
        throw new ApiError(409,'DIRECTORY_READ_ONLY','Reset this password in its directory');
      return (await issueLink(client,id,'reset')).result as LinkResult;
    });
  }

  async consume(purpose: Purpose, body: unknown) {
    const {token,password} = parse(acceptSchema,body);
    await this.db.transaction(async tx => {
      const {client} = tx;
      if (purpose === 'invite') await this.access.lockPermissionChanges(client);
      const digest = tokenHash(token);
      // All account changes acquire the user lock before modifying links or sessions.
      const {rows:[owner]} = await client.query<{id:string; email:string}>(`
        SELECT u.id,u.email FROM users u JOIN account_links l ON l.user_id=u.id
        WHERE l.token_hash=$1 AND l.expires_at>clock_timestamp() AND u.active AND NOT u.service_account
          AND (l.purpose=$2 OR ($2='reset' AND l.purpose='self-reset'))
          AND ($2<>'invite' OR u.status='invited')
          AND ($2<>'reset' OR NOT EXISTS(SELECT FROM directory_sync_users WHERE user_id=u.id)) FOR UPDATE OF u`, [digest,purpose]);
      if (!owner) throw invalidLink();
      const {id,email} = owner;
      const groupIds = purpose === 'invite'
        ? (await client.query<{group_id:string}>('SELECT group_id FROM invitation_groups WHERE token_hash=$1',[digest])).rows.map(group=>group.group_id)
        : [];
      if (purpose === 'invite') await inviteDomain(client,email);
      const {rows:[claim]} = await client.query<{mail_delivery_id:string|null}>(`
        DELETE FROM account_links l WHERE l.token_hash=$1 AND l.user_id=$2 AND l.expires_at>clock_timestamp()
          AND ((l.purpose=$3 AND (l.mail_delivery_id IS NULL OR EXISTS (
            SELECT 1 FROM mail_delivery d WHERE d.id=l.mail_delivery_id AND d.user_id=$2 AND d.security_kind='invitation'
              AND d.security_address_hash=$4
          ))) OR ($3='reset' AND l.purpose='self-reset' AND EXISTS (
            SELECT 1 FROM mail_delivery d JOIN mail_verified_addresses v ON v.user_id=d.user_id AND v.email=$5
            WHERE d.id=l.mail_delivery_id AND d.security_address_verified_at=v.verified_at AND d.security_address_hash=$4
          ))) RETURNING l.mail_delivery_id`,[digest,id,purpose,tokenHash(email),email]);
      if (!claim) throw invalidLink();
      await client.query('DELETE FROM account_links WHERE user_id=$1',[id]);
      if (purpose === 'invite') {
        await client.query('DELETE FROM sso_signup_pending WHERE user_id=$1',[id]);
        await client.query('SELECT directory_add_default_groups($1)',[id]);
        if (groupIds.length) await client.query(`
          INSERT INTO permission_group_members(group_id,user_id)
          SELECT id,$1 FROM permission_groups g WHERE id=ANY($2::uuid[])
            AND NOT EXISTS(SELECT FROM sso_group_maps WHERE group_id=g.id) ON CONFLICT DO NOTHING`,[id,groupIds]);
        if (claim.mail_delivery_id) await client.query(`
          INSERT INTO mail_verified_addresses(user_id,email) VALUES($1,$2)
          ON CONFLICT(user_id) DO UPDATE SET email=excluded.email,verified_at=statement_timestamp()`, [id,email]);
      }
      await installPassword(tx,id,password);
      await revokeSessions(tx,id);
    });
  }
}

function knownInvitationConflict(error: unknown) {
  if (!(error instanceof ApiError)) return;
  const {error:info} = error.getResponse() as {error:{code:string}};
  if (info.code === 'EMAIL_IN_USE' || info.code === 'SSO_INVITE_DOMAIN') return info.code;
}
