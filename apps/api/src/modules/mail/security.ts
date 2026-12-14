import {siteBaseUrl} from '../../core/site-settings';
import {Inject, Injectable} from '@nestjs/common';
import {createHmac, randomUUID, timingSafeEqual} from 'node:crypto';
import {createRegionalFormatters, type Actor, type DeliveredEvent} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService, ApiError, Database, tokenHash, type Transaction} from '../../core';
import {MailSettings} from './settings';
import {securityAttempt} from './security-attempts';
import {escapeMailHtml as escape, mailHtmlRoot, mailSubject, mailTranslator, type MailLanguage} from './messages';

type SecurityNotice = Extract<DeliveredEvent,{type:'mfa.security.notice'}>;
type SecurityKind = SecurityNotice['payload']['kind'] | 'password-reset' | 'token-verification' | 'sso-claimed' | 'sso-released' | 'sso-grace' | 'invitation';

const addressHash = "encode(sha256(convert_to(u.email,'UTF8')),'hex')";
const queued = {status:'queued'} as const;
const tokenStepUpRequired = () => new ApiError(403,'TOKEN_VERIFICATION_REQUIRED','Verify your identity to manage API tokens');

function secretFor(key: string, purpose: 'password-reset'|'token-verification'|'invitation', id: string) {
  return createHmac('sha256',Buffer.from(key,'base64url')).update('taskcup-mail:'+purpose+':'+id).digest();
}
const passwordResetToken = (key: string,id: string) => secretFor(key,'password-reset',id).toString('hex');
const tokenCode = (key: string,id: string) => String(secretFor(key,'token-verification',id).readUInt32BE() % 100_000_000).padStart(8,'0');
const invitationSecret = (key: string, id: string) => secretFor(key,'invitation',id).toString('hex');

export async function prepareInvitationMail(client: PoolClient, userId: string, key: string) {
  const {rows: [job]} = await client.query<{id: string}>(`
    INSERT INTO mail_delivery(user_id,security_address_hash,security_kind,available_at)
    SELECT u.id,${addressHash},'invitation','infinity' FROM users u WHERE u.id=$1 RETURNING id`, [userId]);
  return {id: job!.id, secret: invitationSecret(key, job!.id)};
}

async function enqueue(tx: Transaction, id: string, userId: string, kind: SecurityKind) {
  const result = await tx.client.query(`INSERT INTO mail_delivery(
      id,user_id,security_address_hash,security_address_verified_at,security_kind,available_at)
    SELECT $1,u.id,${addressHash},v.verified_at,$3,'infinity'
    FROM users u JOIN mail_verified_addresses v ON v.user_id=u.id AND v.email=u.email WHERE u.id=$2`,
    [id,userId,kind]);
  if (!result.rowCount) return false;
  tx.publish({type:'security-verification.delivery.requested',payload:{id}});
  return true;
}

export async function enqueueSecurityNotice(client: Pick<PoolClient,'query'>, event: SecurityNotice) {
  const {rowCount} = await client.query(`INSERT INTO mail_delivery(id,user_id,security_address_hash,security_address_verified_at,security_kind)
    SELECT e.id,u.id,${addressHash},v.verified_at,$3
    FROM users u JOIN mail_verified_addresses v ON v.user_id=u.id AND v.email=u.email
    JOIN outbox_events e ON e.id=$1
    WHERE u.id=$2 AND u.status='active' AND NOT u.service_account AND v.verified_at<=e.created_at
      AND e.created_at>clock_timestamp()-interval '7 days' AND EXISTS (SELECT 1 FROM mail_smtp)
    ON CONFLICT(id) DO NOTHING`, [event.id,event.payload.userId,event.payload.kind]);
  return rowCount;
}

// Evaluated again when the SMTP worker changes a prepared message to sending.
export const eligibleSecurityDelivery = `(CASE WHEN d.security_kind='invitation' THEN EXISTS (
  SELECT 1 FROM users u JOIN account_links l ON l.user_id=u.id AND l.purpose='invite'
  CROSS JOIN sso_policy s
  WHERE u.id=d.user_id AND u.status='invited' AND d.security_address_hash=${addressHash}
    AND l.mail_delivery_id=d.id AND l.expires_at>clock_timestamp()
    AND (NOT s.restrict_invites OR EXISTS (
      SELECT 1 FROM sso_domains sd WHERE sd.approved AND sd.name=split_part(u.email,'@',2)))
) ELSE (
  EXISTS (SELECT 1 FROM users u JOIN mail_verified_addresses v ON v.user_id=u.id AND v.email=u.email
    WHERE u.id=d.user_id AND u.status='active' AND NOT u.service_account
      AND d.security_address_hash=${addressHash} AND d.security_address_verified_at=v.verified_at)
  AND (d.sso_notice_id IS NULL OR EXISTS (
    SELECT FROM sso_domain_notices n JOIN users recipient ON recipient.id=d.user_id
    WHERE n.revision=d.sso_notice_id AND d.security_kind='sso-'||n.kind
      AND (n.kind='grace' OR split_part(recipient.email,'@',2)=n.domain)
      AND (n.expires_at IS NULL OR n.expires_at>statement_timestamp())))
  AND CASE d.security_kind
    WHEN 'password-reset' THEN EXISTS (
      SELECT 1 FROM account_links l WHERE l.mail_delivery_id=d.id AND l.user_id=d.user_id
        AND l.purpose='self-reset' AND l.expires_at>clock_timestamp())
    WHEN 'token-verification' THEN EXISTS (
      SELECT 1 FROM token_verification_challenges t JOIN sessions s ON s.id=t.session_id
      JOIN users u ON u.id=s.user_id AND u.session_generation=t.session_generation
      WHERE t.delivery_id=d.id AND s.user_id=d.user_id AND t.attempts<5
        AND t.expires_at>clock_timestamp() AND account_session_live(s)
        AND EXISTS (SELECT 1 FROM account_security_policy WHERE token_verification))
    ELSE true END
) END)`;

@Injectable()
export class MailSecurity {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(MailSettings) private readonly settings: MailSettings,
    @Inject(AccessService) private readonly access:AccessService,
  ) {}

  allowPasswordReset(email: string, ip: string) {
    return this.db.transaction(async ({client}) => {
      if (!(await securityAttempt(client,'forgot:ip:'+tokenHash(ip),12,900))) return false;
      return securityAttempt(client,'forgot:email:'+tokenHash(email),1,300);
    });
  }

  queuePasswordReset(email: string) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      if (!(await this.settings.tryEnabled(client))) return;

      const {rows:[user]} = await client.query<{id:string}>(`
        SELECT u.id FROM users u JOIN mail_verified_addresses v ON v.user_id=u.id AND v.email=u.email
        WHERE u.email=$1 AND u.status='active' AND NOT u.service_account
          AND NOT EXISTS(SELECT FROM directory_sync_users WHERE user_id=u.id) FOR SHARE OF u`,[email]);
      if (!user) return;
      const key = await this.settings.signingKey(client);
      if (!key) return;

      const id = randomUUID();
      if (!(await enqueue(tx,id,user.id,'password-reset'))) return;
      await client.query(`INSERT INTO account_links(user_id,purpose,token_hash,expires_at,mail_delivery_id)
        VALUES($1,'self-reset',$2,statement_timestamp()+interval '1 hour',$3)
        ON CONFLICT(user_id,purpose) DO UPDATE SET token_hash=excluded.token_hash,
          expires_at=excluded.expires_at,mail_delivery_id=excluded.mail_delivery_id`,
        [user.id,tokenHash(passwordResetToken(key,id)),id]);
    });
  }

  requestTokenVerification(actor: Actor) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      const {rows:[account]} = await client.query<{verified:boolean|null; enabled:boolean; session_generation:string}>(`
        SELECT u.session_generation,v.email=u.email AS verified,p.token_verification AS enabled
        FROM users u LEFT JOIN mail_verified_addresses v ON v.user_id=u.id
        JOIN sessions s ON s.user_id=u.id CROSS JOIN account_security_policy p
        WHERE u.id=$1 AND s.id=$2 AND u.status='active' AND NOT u.service_account AND account_session_live(s)
        FOR SHARE OF u,s`, [actor.id,actor.sessionId]);
      if (!account) throw new ApiError(401,'UNAUTHENTICATED','Sign in required');
      if (!account.enabled) throw new ApiError(409,'TOKEN_VERIFICATION_DISABLED','Token verification is disabled');
      if (!account.verified) throw new ApiError(409,'MAIL_ADDRESS_UNVERIFIED','Verify your email address first');
      await this.settings.ensureEnabled(client);
      if (!(await securityAttempt(client,'token:'+actor.id,1,60)))
        throw new ApiError(429,'RATE_LIMITED','Wait before requesting another verification code');

      const id = randomUUID();
      if (!(await enqueue(tx,id,actor.id,'token-verification')))
        throw new ApiError(409,'MAIL_ADDRESS_UNVERIFIED','Verify your email address first');
      await client.query(`INSERT INTO token_verification_challenges(session_id,delivery_id,session_generation) VALUES($1,$2,$3)
        ON CONFLICT(session_id) DO UPDATE SET delivery_id=excluded.delivery_id,
          session_generation=excluded.session_generation,expires_at=excluded.expires_at,attempts=0`,
        [actor.sessionId,id,account.session_generation]);
      return queued;
    });
  }

  async confirmTokenVerification(actor: Actor, code: string) {
    const accepted = await this.db.transaction(async ({client}) => {
      const {rows:[account]} = await client.query<{email:string;session_generation:string; verified_at:string}>(`
        SELECT u.email,u.session_generation,v.verified_at::text FROM users u JOIN mail_verified_addresses v ON v.user_id=u.id AND v.email=u.email
        WHERE u.id=$1 AND u.status='active' AND NOT u.service_account FOR SHARE OF u`, [actor.id]);
      if (!account) return false;
      const live = await client.query(`SELECT 1 FROM sessions s WHERE id=$1 AND user_id=$2
        AND account_session_live(s) FOR UPDATE`,[actor.sessionId,actor.id]);
      if (!live.rowCount) return false;
      const {rows:[challenge]} = await client.query<{delivery_id:string}>(`
        UPDATE token_verification_challenges t SET attempts=t.attempts+1
        FROM mail_delivery d,account_security_policy p
        WHERE t.session_id=$1 AND t.delivery_id=d.id AND d.security_address_hash=$2
          AND d.security_address_verified_at=$4
          AND p.token_verification AND t.session_generation=$3 AND t.attempts<5 AND t.expires_at>clock_timestamp()
        RETURNING t.delivery_id`, [actor.sessionId,tokenHash(account.email),account.session_generation,account.verified_at]);
      if (!challenge) return false;
      const key = await this.settings.signingKey(client);
      if (!key || !timingSafeEqual(Buffer.from(tokenCode(key,challenge.delivery_id)),Buffer.from(code))) return false;
      await client.query('DELETE FROM token_verification_challenges WHERE session_id=$1',[actor.sessionId]);
      await client.query(`UPDATE sessions SET tokens_verified_until=clock_timestamp()+interval '30 minutes',
        token_verified_address_hash=$2,token_verified_address_at=$3 WHERE id=$1`,
        [actor.sessionId,tokenHash(account.email),account.verified_at]);
      return true;
    });
    if (!accepted) throw new ApiError(400,'TOKEN_VERIFICATION_CODE','Invalid or expired verification code');
  }

  async mayReceiveGrace(client:Pick<PoolClient,'query'>,userId:string,lock=false) {
    const {rows:[person]}=await client.query<{id:string;sysadmin:boolean}>(`
      SELECT id,sysadmin FROM users WHERE id=$1 AND status='active' AND NOT service_account${lock?' FOR SHARE':''}`,[userId]);
    return !!person && this.access.can({...person,sessionId:''},'sso.manage',{},client,'read');
  }

  async eligible(id: string, email: string) {
    const {rows:[job]} = await this.db.pool.query<{kind:SecurityKind;user_id:string}>(`
      SELECT d.security_kind AS kind,d.user_id FROM mail_delivery d WHERE d.id=$1 AND d.security_kind IS NOT NULL
        AND d.security_address_hash=$2 AND ${eligibleSecurityDelivery}`,[id,tokenHash(email)]);
    if (job?.kind==='sso-grace' && !await this.mayReceiveGrace(this.db.pool,job.user_id)) return;
    return job?.kind;
  }

  async message(id: string, email: string, locale: MailLanguage) {
    const kind = await this.eligible(id,email);
    if (!kind) return;
    const {language, regionalFormats} = locale;
    const translate = mailTranslator(locale);
    const localized = (action: {link:string}|{code:string}, fields?: Record<string, string>) =>
      securityMessage(language, translate('security.' + kind + '.subject', undefined, fields),
        translate('security.' + kind + '.body', undefined, fields), action);
    if (kind === 'invitation') {
      const key = await this.settings.signingKey();
      if (!key) return;
      const link = new URL('/invite',await siteBaseUrl(this.db.pool));
      link.searchParams.set('token',invitationSecret(key,id));
      return localized({link:link.href});
    }
    if (kind === 'password-reset' || kind === 'token-verification') {
      const key = await this.settings.signingKey();
      if (!key) return;
      if (kind === 'password-reset') {
        const reset = new URL('/reset',await siteBaseUrl(this.db.pool));
        reset.searchParams.set('token', passwordResetToken(key,id));
        return localized({link:reset.href});
      }
      return localized({code:tokenCode(key,id)});
    }

    if (kind==='sso-claimed' || kind==='sso-released' || kind==='sso-grace') {
      const {rows:[notice]}=await this.db.pool.query<{domain:string;expires_at:Date|null}>(`
        SELECT n.domain,n.expires_at FROM mail_delivery d JOIN sso_domain_notices n ON n.revision=d.sso_notice_id
        WHERE d.id=$1`,[id]);
      if (!notice) return;
      const link=new URL(kind==='sso-grace'?'/admin/sso?section=domains':'/profile',await siteBaseUrl(this.db.pool)).href;
      if (kind==='sso-grace') {
        const date=notice.expires_at ? createRegionalFormatters(language,'UTC',regionalFormats).dateOnly(notice.expires_at) : '';
        return localized({link}, {domain:notice.domain,date});
      }
      return localized({link}, {domain:notice.domain});
    }
    const path = kind==='oauth-refresh-reuse' || kind==='oauth-code-reuse' ? '/profile' : '/profile/security';
    return localized({link:new URL(path,await siteBaseUrl(this.db.pool)).href});
  }
}

export async function requireTokenVerification(client: PoolClient, actor: Actor) {
  const {rows:[decision]} = await client.query<{allowed:boolean}>(`
    WITH verified AS (
      UPDATE sessions s SET tokens_verified_until=clock_timestamp()+interval '30 minutes'
      FROM account_security_policy p,users u,mail_verified_addresses v
      WHERE p.token_verification AND s.id=$1 AND s.user_id=$2 AND u.id=s.user_id
        AND u.status='active' AND NOT u.service_account AND v.user_id=u.id AND v.email=u.email
        AND s.token_verified_address_hash=${addressHash} AND s.token_verified_address_at=v.verified_at
        AND s.tokens_verified_until>clock_timestamp() AND account_session_live(s) RETURNING 1
    ) SELECT NOT token_verification OR EXISTS (SELECT 1 FROM verified) AS allowed
    FROM account_security_policy`,[actor.sessionId,actor.id]);
  if (!decision?.allowed) throw tokenStepUpRequired();
}

function securityMessage(
  language: MailLanguage['language'], subject: string, instruction: string, action?: {link:string}|{code:string},
) {
  const value = action ? ('link' in action ? action.link : action.code) : '';
  const htmlValue=escape(value);
  const detail = !action ? '' : 'link' in action
    ? '<p><a href="'+htmlValue+'">'+htmlValue+'</a></p>'
    : '<p><strong>'+htmlValue+'</strong></p>';
  return {
    subject: mailSubject(subject),
    text: value ? instruction+'\n\n'+value : instruction,
    html: mailHtmlRoot(language)+'<meta charset="utf-8"><h1>'+escape(subject)+'</h1><p>'+
      escape(instruction)+'</p>'+detail+'</html>',
  };
}
