import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { createPrivateKey, randomBytes } from 'node:crypto';
import { defaultMailPreferences, type MailPreferences, type MailSmtpInput, type MailSmtpView, type MailTestStatus, type Actor } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { ApiError, Database, wakeWorkOnCommit } from '../../core';
import { resolveOutboundSocket } from '../../core/outbound-socket';
import { SecretStore } from '../secrets';
import {mailDeliveryWork} from './delivery-claims';
import {initializeMailQueueLimits} from './queue-limits';

const secret = (reference: string) => ({namespace: 'mail', reference});
const passwordRef = secret('smtp-password');
const dkimRef = secret('dkim-private-key');
const signingRef = secret('capability-signing-key');
const settingLock = "SELECT pg_advisory_xact_lock(hashtext('mail.smtp.settings'))";
const disabled = () => new ApiError(409, 'MAIL_DISABLED', 'Outgoing mail is disabled');

type Connection = Pick<PoolClient, 'query'>;
type SmtpRow = Pick<MailSmtpView, 'host'|'port'|'security'|'username'|'from'> & {
  revision: string;
  domain: string | null;
  selector: string | null;
  retryAfter: Date | null;
  hasError: boolean;
  unsubscribeAddress: string | null;
};

export type SmtpSettings = SmtpRow & {password: string | null; privateKey: string | null};

@Injectable()
export class MailSettings implements OnModuleInit {
  private cachedTransport?: SmtpSettings;

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(SecretStore) private readonly secrets: SecretStore,
  ) {}

  onModuleInit() {
    return initializeMailQueueLimits(this.db.pool);
  }

  private async row(connection: Connection) {
    const {rows: [row]} = await connection.query<SmtpRow>(
      'SELECT revision,host,port,security,username,sender AS "from",dkim_domain AS domain,' +
      'dkim_selector AS selector,retry_after AS "retryAfter",last_error IS NOT NULL AS "hasError",' +
      'unsubscribe_address AS "unsubscribeAddress" FROM mail_smtp',
    );
    return row;
  }

  async smtp(connection: Connection = this.db.pool): Promise<{settings: MailSmtpView | null}> {
    const row = await this.row(connection);
    if (!row) return {settings: null};
    const {host, port, security, username, from, domain, selector, unsubscribeAddress} = row;
    const passwordConfigured = (await this.secrets.metadata(connection, passwordRef)).configured;
    const dkim = domain && selector
      ? {domain, selector, privateKeyConfigured: (await this.secrets.metadata(connection, dkimRef)).configured}
      : null;
    return {settings: {host, port, security, username, from, unsubscribeAddress, passwordConfigured, dkim}};
  }

  async configure(input: MailSmtpInput) {
    await resolveOutboundSocket(this.db.pool,input.host, input.port);
    if (input.dkim?.privateKey) {
      try {
        const key = createPrivateKey(input.dkim.privateKey);
        if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 1024) throw new Error();
      } catch { throw new ApiError(400, 'MAIL_DKIM_KEY', 'Use a PEM-encoded RSA private key of at least 1024 bits'); }
    }
    return this.db.transaction(async ({client}) => {
      await client.query(settingLock);
      const current = await this.row(client);
      const {host, port, security, username, from} = input;
      if (!username) await this.secrets.remove(client, passwordRef);
      else if (input.password !== undefined) await this.secrets.put(client, passwordRef, input.password);
      else if (current?.host !== host || current?.username !== username || !(await this.secrets.metadata(client, passwordRef)).configured)
        throw new ApiError(400, 'MAIL_PASSWORD_REQUIRED', 'Supply a password for this SMTP login');

      const dkim = input.dkim === undefined ? current : input.dkim;
      if (input.dkim === null) await this.secrets.remove(client, dkimRef);
      if (input.dkim?.privateKey) await this.secrets.put(client, dkimRef, input.dkim.privateKey);
      if (dkim?.domain && !(await this.secrets.metadata(client, dkimRef)).configured)
        throw new ApiError(400, 'MAIL_DKIM_KEY', 'Supply a DKIM private key');
      if (dkim?.domain && from.split('@').at(-1)?.toLowerCase() !== dkim.domain.toLowerCase())
        throw new ApiError(400, 'MAIL_DKIM_DOMAIN', 'The DKIM domain must match the sender address');
      await client.query(
        `INSERT INTO mail_smtp(host,port,security,username,sender,dkim_domain,dkim_selector,unsubscribe_address) VALUES($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT(singleton) DO UPDATE SET revision=gen_random_uuid(),retry_after=NULL,host=excluded.host,
           port=excluded.port,security=excluded.security,username=excluded.username,sender=excluded.sender,
           dkim_domain=excluded.dkim_domain,dkim_selector=excluded.dkim_selector,unsubscribe_address=excluded.unsubscribe_address,
           last_error=NULL,permanent_failures=0`,
        [host, port, security, username, from, dkim?.domain ?? null, dkim?.selector ?? null,
          input.unsubscribeAddress === undefined ? current?.unsubscribeAddress ?? null : input.unsubscribeAddress],
      );
      if (!(await this.secrets.metadata(client, signingRef)).configured)
        await this.secrets.put(client, signingRef, randomBytes(32).toString('base64url'));
      wakeWorkOnCommit(client,mailDeliveryWork);
      return this.smtp(client);
    });
  }

  disable() {
    return this.db.transaction(async ({client}) => {
      await client.query(settingLock);
      await client.query('DELETE FROM mail_smtp');
      await this.secrets.remove(client, passwordRef);
      await this.secrets.remove(client, dkimRef);
      await client.query(`UPDATE mail_delivery SET state='skipped',completed_at=clock_timestamp()
        WHERE state IN ('queued','retry','preparing')`);
      wakeWorkOnCommit(client,mailDeliveryWork);
    });
  }

  async signingKey(connection: Connection = this.db.pool) {
    return this.secrets.read(connection, signingRef);
  }

  invalidateTransport(revision?: string) {
    if (this.cachedTransport?.revision !== revision) this.cachedTransport = undefined;
  }

  async transport() {
    const current = await this.row(this.db.pool);
    this.invalidateTransport(current?.revision);
    if (!current || (current.retryAfter && +current.retryAfter > Date.now())) return null;
    if (this.cachedTransport) return {...this.cachedTransport, ...current};

    // Read credentials under the same settings lock as their revision.
    return this.db.transaction(async ({client}) => {
      await client.query("SELECT pg_advisory_xact_lock_shared(hashtext('mail.smtp.settings'))");
      const row = await this.row(client);
      if (!row || (row.retryAfter && +row.retryAfter > Date.now())) return null;
      const password = row.username ? await this.secrets.read(client, passwordRef) : null;
      const privateKey = row.domain ? await this.secrets.read(client, dkimRef) : null;
      return this.cachedTransport = {...row, password, privateKey};
    });
  }

  async preferences(userId: string): Promise<MailPreferences> {
    const {rows: [row]} = await this.db.pool.query<MailPreferences>(
      'SELECT enabled,digest,timing,events,format FROM mail_preferences WHERE user_id=$1', [userId],
    );
    if (!row) return defaultMailPreferences;
    const {format, ...preferences} = row;
    return format === null ? preferences : row;
  }

  async recipientFormat(userId:string,connection:Connection = this.db.pool) {
    const {rows:[row]} = await connection.query<{format:'html'|'text'}>(`
      SELECT coalesce((SELECT format FROM mail_preferences WHERE user_id=$1),
        admin_site_setting('defaults')->>'emailFormat','html') AS format`,[userId]);
    return row!.format;
  }

  async savePreferences(userId: string, input: MailPreferences) {
    const {rows: [row]} = await this.db.pool.query<Pick<MailPreferences,'format'>>(
      `INSERT INTO mail_preferences(user_id,enabled,digest,events,timing,format) VALUES($1,$2,$3,$4,$5,$6)
       ON CONFLICT(user_id) DO UPDATE SET enabled=excluded.enabled,digest=excluded.digest,events=excluded.events,
         timing=excluded.timing,format=CASE WHEN $7 THEN excluded.format ELSE mail_preferences.format END
       RETURNING format`,
      [userId, input.enabled, input.digest, input.events, input.timing, input.format, input.format !== undefined],
    );
    const {format, ...preferences} = input;
    return {...preferences, ...(format !== undefined || row?.format ? {format: row?.format} : {})};
  }

  async unsubscribe(userId: string) {
    await this.db.pool.query(`INSERT INTO mail_preferences(user_id,enabled,events)
      SELECT id,false,$2 FROM users WHERE id=$1 ON CONFLICT(user_id) DO UPDATE SET enabled=false`,
      [userId, defaultMailPreferences.events]);
  }

  async ensureEnabled(client: PoolClient) {
    if (!(await this.tryEnabled(client))) throw disabled();
  }

  async tryEnabled(client: PoolClient) {
    await client.query("SELECT pg_advisory_xact_lock_shared(hashtext('mail.smtp.settings'))");
    return !!(await this.row(client));
  }

  async available() {
    return {available: !!(await this.db.pool.query('SELECT 1 FROM mail_smtp')).rowCount};
  }

  requestTest(actor: Actor, to: string) {
    return this.db.transaction(async tx => {
      await this.ensureEnabled(tx.client);
      const {rows: [job]} = await tx.client.query<{id: string}>(
        'INSERT INTO mail_delivery(user_id,test_to,available_at) VALUES($1,$2,\'infinity\') RETURNING id', [actor.id, to],
      );
      tx.publish({type: 'mail.test.requested', payload: {id: job!.id}});
      return {id: job!.id, status: 'queued' as const};
    });
  }

  async testStatus(id: string) {
    const {rows: [job]} = await this.db.pool.query<{state: string}>(
      'SELECT state FROM mail_delivery WHERE id=$1 AND test_to IS NOT NULL', [id],
    );
    if (!job) throw new ApiError(404, 'NOT_FOUND', 'Test delivery not found');
    const status: MailTestStatus = job.state === 'sent' || job.state === 'uncertain' ? job.state
      : ['sending','preparing'].includes(job.state) ? 'sending'
      : ['skipped','failed'].includes(job.state) ? 'failed' : 'queued';
    return {id, status};
  }
}
