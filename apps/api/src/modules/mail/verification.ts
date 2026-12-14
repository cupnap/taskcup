import { Inject, Injectable } from '@nestjs/common';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Actor } from '@taskcup/shared';
import { ApiError, Database, type Transaction } from '../../core';
import { MailSettings } from './settings';
import {escapeMailHtml, mailHtmlRoot, mailSubject, mailTranslator, type MailLanguage} from './messages';

function challengeCode(id: string, key: string) {
  const digest = createHmac('sha256', Buffer.from(key, 'base64url')).update('taskcup-mail:verification:' + id).digest();
  return String(digest.readUInt32BE() % 100_000_000).padStart(8, '0');
}

export async function verifiedMailActor(client: Pick<Database['pool'], 'query'>, email: string): Promise<Actor | null> {
  const {rows: [actor]} = await client.query<Actor>(`
    SELECT u.id,u.sysadmin,'' AS "sessionId" FROM users u
    JOIN mail_verified_addresses v ON v.user_id=u.id AND v.email=u.email
    WHERE u.email=$1 AND u.status='active' AND NOT u.service_account FOR SHARE`, [email]);
  return actor ?? null;
}

@Injectable()
export class MailVerification {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(MailSettings) private readonly settings: MailSettings,
  ) {}

  async status(userId: string) {
    const {rowCount} = await this.db.pool.query(`
      SELECT 1 FROM mail_verified_addresses v JOIN users u ON u.id=v.user_id AND u.email=v.email
      WHERE v.user_id=$1 AND u.active AND NOT u.service_account`, [userId]);
    return {verified: !!rowCount};
  }

  request(userId: string) {
    return this.db.transaction(tx => this.queue(tx,userId));
  }

  async queue(tx:Transaction,userId:string) {
    await this.settings.ensureEnabled(tx.client);
    await tx.client.query('SELECT id FROM users WHERE id=$1 FOR SHARE', [userId]);
    const id = randomUUID();
    const {rowCount} = await tx.client.query(`
      INSERT INTO mail_verification_challenges(user_id,id,email)
      SELECT id,$2,email FROM users u WHERE id=$1 AND u.active AND NOT u.service_account
        AND NOT EXISTS (SELECT 1 FROM mail_verified_addresses v WHERE v.user_id=u.id AND v.email=u.email)
      ON CONFLICT(user_id) DO UPDATE SET id=excluded.id,email=excluded.email,created_at=excluded.created_at,
        expires_at=excluded.expires_at,attempts=0
      WHERE mail_verification_challenges.created_at<=clock_timestamp()-interval '1 minute'`, [userId, id]);
    if (!rowCount) {
      const {rows: [verified]} = await tx.client.query(`
        SELECT 1 FROM mail_verified_addresses v JOIN users u ON u.id=v.user_id AND u.email=v.email WHERE u.id=$1`, [userId]);
      if (verified) throw new ApiError(409, 'MAIL_ALREADY_VERIFIED', 'The email address is already verified');
      throw new ApiError(429, 'MAIL_VERIFICATION_RATE_LIMIT', 'Wait before requesting a new verification code');
    }
    await tx.client.query(`
      INSERT INTO mail_delivery(id,user_id,verify_address,available_at) VALUES($1,$2,true,'infinity')`, [id, userId]);
    tx.publish({type: 'mail.verification.requested', payload: {id}});
    return {status: 'queued' as const};
  }

  async confirm(userId: string, code: string) {
    const accepted = await this.db.transaction(tx=>this.verifyCode(tx,userId,code));
    if (!accepted) throw new ApiError(400, 'MAIL_VERIFICATION_CODE', 'Invalid or expired email verification code');
  }

  async verifyCode({client}:Transaction,userId:string,code:string) {
    await client.query('SELECT id FROM users WHERE id=$1 FOR SHARE', [userId]);
    const {rows: [challenge]} = await client.query<{id: string; email: string}>(`
      UPDATE mail_verification_challenges c SET attempts=attempts+1
      FROM users u WHERE u.id=c.user_id AND c.user_id=$1 AND u.email=c.email AND u.active
        AND c.expires_at>clock_timestamp() AND c.attempts<5
      RETURNING c.id,c.email`, [userId]);
    if (!challenge) return false;
    const key = await this.settings.signingKey(client);
    if (!key || !timingSafeEqual(Buffer.from(challengeCode(challenge.id, key)), Buffer.from(code))) return false;
    await client.query(`
      INSERT INTO mail_verified_addresses(user_id,email) VALUES($1,$2)
      ON CONFLICT(user_id) DO UPDATE SET email=excluded.email,verified_at=clock_timestamp()`, [userId, challenge.email]);
    await client.query('DELETE FROM mail_verification_challenges WHERE user_id=$1 AND id=$2', [userId, challenge.id]);
    return true;
  }

  async message(id: string, email: string, locale: MailLanguage) {
    const {rowCount} = await this.db.pool.query(`
      SELECT 1 FROM mail_verification_challenges
      WHERE id=$1 AND email=$2 AND expires_at>clock_timestamp() AND attempts<5`, [id, email]);
    if (!rowCount) return;
    const key = await this.settings.signingKey();
    if (!key) return;
    const code = challengeCode(id, key);
    const translate = mailTranslator(locale);
    const subject = translate('verification.subject');
    const instruction = translate('verification.body');
    return {
      subject: mailSubject(subject), text: [instruction, code].join('\n\n'),
      html: mailHtmlRoot(locale.language) + '<meta charset="utf-8"><h1>' +
        escapeMailHtml(subject) + '</h1><p>' + escapeMailHtml(instruction) + '</p><p><strong>' + code + '</strong></p></html>',
    };
  }
}
