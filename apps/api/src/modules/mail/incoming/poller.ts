import { DiagnosticJobs } from '../../../core/diagnostics/jobs';
import { withSchedulerLeaseCleanup } from '../../../core/scheduler-fence';
import { SchedulerLeadership } from '../../../core/scheduler-leadership';
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import type { MailHandlerLog } from '@taskcup/shared';
import { Database } from '../../../core';
import { BackgroundPoll } from '../../../core/background-poll';
import { SecretStore } from '../../secrets';
import { imapClient, moveOrFlag } from './imap';
import { IncomingMessages, type InboxLease, type IncomingUid } from './messages';
import { maxRawMailBytes } from './parser';
import { defaultCheckInterval, imapReference, mailIncomingWork } from './settings';

const batchSize = 25;
const uidWindow = 1000;
const concurrency = 3;
const idleMs = 750;
const pollDeadlineMs = 45_000;
const activeProject = 'NOT p.archived AND p.trashed_at IS NULL';
const liveLease = 'h.id=$1 AND h.lease_id=$2 AND h.lease_until>clock_timestamp()';
// Leave time to unwind the IMAP command before the scheduler transaction times out.
const dispositionDeadlineMs = 5000;
type Imap = Awaited<ReturnType<typeof imapClient>>;
type ConnectionCode = Extract<MailHandlerLog['code'], `IMAP_${string}`>;
class PollError extends Error {
  constructor(readonly code: ConnectionCode) { super(code); }
}

function errorStatus(error: unknown): ConnectionCode {
  if (error instanceof PollError) return error.code;
  if (error && typeof error === 'object' && 'authenticationFailed' in error && error.authenticationFailed === true)
    return 'IMAP_AUTH';
  return 'IMAP_CONNECTION';
}

function tooLarge(error: unknown) {
  if (!error || typeof error !== 'object' || !('code' in error)) return false;
  return error.code === 'LiteralTooLarge' || error.code === 'ResponseTooLarge';
}

@Injectable()
export class MailPoller implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly controller = new AbortController();
  private readonly poller: BackgroundPoll;
  private unwatch?: () => void;
  private readonly diagnostic: ReturnType<DiagnosticJobs['register']>;
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(SecretStore) private readonly store: SecretStore,
    @Inject(IncomingMessages) private readonly messages: IncomingMessages,
    @Inject(SchedulerLeadership) private readonly leadership: SchedulerLeadership,
    @Inject(DiagnosticJobs) jobs: DiagnosticJobs,
  ) {
    this.diagnostic = jobs.register(mailIncomingWork);
    this.poller = new BackgroundPoll(async () =>
      await this.leadership.tryRun(mailIncomingWork,this.controller.signal,signal=>this.tick(signal)) ?? 'idle', {
      idle:{initialMs:idleMs,maxMs:2000},
      diagnostic:this.diagnostic,
      onError:() => {
        Logger.warn('Incoming mail poll could not record state', MailPoller.name);
        return 5000;
      },
    });
  }

  onApplicationBootstrap() {
    this.unwatch = this.db.onWork(mailIncomingWork, () => this.poller.wake());
    this.poller.start();
  }

  async onModuleDestroy() {
    this.controller.abort();
    this.unwatch?.();
    await this.poller.stop();
    this.diagnostic.remove();
  }

  private async tick(signal: AbortSignal) {
    const {rows:[next]} = await this.db.pool.query<{waitMs:number|null}>(`
      SELECT ceil((extract(epoch FROM min(greatest(h.lease_until,
        least(CASE WHEN h.enabled THEN h.next_poll_at END,CASE WHEN h.check_id IS NOT NULL THEN h.next_check_at END))))
        -extract(epoch FROM statement_timestamp()))*1000)::float8 AS "waitMs"
      FROM mail_inbox_handlers h JOIN projects p ON p.id=h.project_id
      WHERE ${activeProject} AND (h.enabled OR h.check_id IS NOT NULL)`);
    if (next!.waitMs===null) return 'idle' as const;
    if (next!.waitMs>0) return {idleUntil:next!.waitMs};
    const {rows} = await this.db.transaction(({client}) => client.query<InboxLease>(
      `WITH next AS (
         SELECT h.id,h.check_id IS NOT NULL AND h.next_check_at<=clock_timestamp() AS checking
         FROM mail_inbox_handlers h JOIN projects p ON p.id=h.project_id
         WHERE ${activeProject} AND (h.lease_until IS NULL OR h.lease_until<=clock_timestamp())
           AND ((h.check_id IS NOT NULL AND h.next_check_at<=clock_timestamp()) OR
             (h.enabled AND h.next_poll_at<=clock_timestamp()))
         ORDER BY least(CASE WHEN h.enabled THEN h.next_poll_at END,CASE WHEN h.check_id IS NOT NULL THEN h.next_check_at END),h.id
         LIMIT $1 FOR UPDATE OF h SKIP LOCKED
       ) UPDATE mail_inbox_handlers h SET lease_id=gen_random_uuid(),lease_until=clock_timestamp()+interval '60 seconds'
         FROM next WHERE h.id=next.id
       RETURNING h.id,h.project_id AS "projectId",h.host,h.port,h.username,h.address,h.folder,
         h.success_folder AS "successFolder",h.error_folder AS "errorFolder",
         h.interval_seconds AS "intervalSeconds",h.enabled,h.create_issue AS "createIssue",
         h.comment_on_reply AS "commentOnReply",h.issue_type_id AS "issueTypeId",h.component_id AS "componentId",
         h.unknown_sender AS "unknownSender",h.service_account_id AS "serviceAccountId",
         h.require_authentication AS "requireAuthentication",h.authserv_id AS "authservId",
         h.sender_limit_per_hour AS "senderLimitPerHour",h.inbox_version AS "inboxVersion",h.uid_validity AS "uidValidity",
         h.acknowledged_uid AS "acknowledgedUid",h.failures,h.lease_id AS "leaseId",CASE WHEN next.checking THEN h.check_id END AS "checkId"`,
      [concurrency],
    ));
    const results = await Promise.allSettled(rows.map(handler => this.poll(handler,signal)));
    if (results.some(result => result.status === 'rejected')) throw new Error('Could not finish mail poll');
    return rows.length ? 0 : idleMs;
  }

  private async poll(handler: InboxLease, shutdown: AbortSignal) {
    if (shutdown.aborted) { await withSchedulerLeaseCleanup(() => this.release(handler)); return; }
    const signal = AbortSignal.any([shutdown, AbortSignal.timeout(pollDeadlineMs)]);
    let client: Imap | undefined;
    let code: ConnectionCode = 'IMAP_OK';
    let more = false;
    const disconnect = () => client?.close();
    try {
      // The lease and encrypted password must come from the same settings
      // version. A concurrent edit cannot send its replacement secret to the old host.
      const password = await this.db.transaction(async ({client: connection}) => {
        const {rowCount} = await connection.query(
          `SELECT 1 FROM mail_inbox_handlers h JOIN projects p ON p.id=h.project_id
           WHERE ${liveLease} AND ${activeProject} FOR SHARE OF h`, [handler.id, handler.leaseId],
        );
        return rowCount ? this.store.read(connection, imapReference(handler.id)) : undefined;
      });
      if (password === undefined) return await this.release(handler);
      if (!password) throw new PollError('IMAP_AUTH');
      client = await imapClient(this.db.pool,handler.host, handler.port, handler.username, password);
      signal.throwIfAborted();
      signal.addEventListener('abort', disconnect, {once: true});
      await client.connect();
      signal.throwIfAborted();
      if (!await this.active(handler)) return await this.release(handler);
      const mailbox = await client.mailboxOpen(handler.folder, {readOnly: !!handler.checkId})
        .catch(() => { throw new PollError('IMAP_FOLDER'); });
      if (!handler.checkId) {
        const remaining = await this.drain(handler, client, mailbox.uidValidity.toString(), mailbox.uidNext, signal);
        if (remaining === null) return await this.release(handler);
        more = remaining;
      }
      signal.throwIfAborted();
    } catch (error) {
      code = signal.aborted ? 'IMAP_CONNECTION' : errorStatus(error);
    } finally {
      signal.removeEventListener('abort', disconnect);
      client?.close();
    }
    if (shutdown.aborted) await withSchedulerLeaseCleanup(() => this.release(handler));
    else await this.finish(handler, code, more);
  }

  private release(handler: InboxLease) {
    return this.db.transaction(({client}) => client.query(
      'UPDATE mail_inbox_handlers SET lease_id=NULL,lease_until=NULL WHERE id=$1 AND lease_id=$2',
      [handler.id, handler.leaseId]));
  }

  private async active(handler: InboxLease) {
    const {rowCount} = await this.db.pool.query(
      `SELECT 1 FROM mail_inbox_handlers h JOIN projects p ON p.id=h.project_id WHERE ${liveLease} AND ${activeProject}`,
      [handler.id, handler.leaseId],
    );
    return !!rowCount;
  }

  private async drain(handler: InboxLease, client: Imap, validity: string, nextUid: number, signal: AbortSignal) {
    let acknowledged = handler.uidValidity === validity ? Number(handler.acknowledgedUid) : 0;
    // Mailboxes that dropped older messages can start at a large UID even
    // when they contain only a few entries. Skip that initial proven gap.
    if (client.mailbox && client.mailbox.exists) {
      const first = await client.fetchOne('1', {uid:true});
      if (first) acknowledged = Math.max(acknowledged, first.uid - 1);
    }
    if (!(await this.acknowledge(handler, {validity, uid: acknowledged}))) return null;
    if (nextUid <= acknowledged + 1) return false;
    const end = Math.min(acknowledged + uidWindow, nextUid - 1);
    const pending = await client.search({uid: (acknowledged + 1) + ':' + end}, {uid:true});
    if (!pending) throw new PollError('IMAP_CONNECTION');
    const uids = pending.filter(uid => uid > acknowledged && uid <= end).sort((a,b) => a-b);
    const folders = new Set<string>();
    for (const uid of uids.slice(0, batchSize)) {
      signal.throwIfAborted();
      if (!await this.active(handler)) return null;
      const current = {uid, validity};
      const existing = await this.messages.receipt(handler, current);
      const outcome = existing ?? await this.read(handler, client, current);
      // No receipt can be written under a suspended lease. Leave the UID in
      // the mailbox for a later poll. A committed receipt can also be replayed.
      if (outcome === null) return null;
      if (outcome) {
        if (!await this.active(handler)) return null;
        const destination = outcome === 'error' || outcome === 'rejected' ? handler.errorFolder : handler.successFolder;
        if (!await this.dispose(handler, client, uid, destination, folders, signal)) return null;
      }
      if (!await this.acknowledge(handler, current)) return null;
    }
    if (uids.length > batchSize) return true;
    return await this.acknowledge(handler, {validity, uid: end}) ? end < nextUid - 1 : null;
  }

  private dispose(handler: InboxLease, client: Imap, uid: number, destination: string|null, folders: Set<string>, signal: AbortSignal) {
    const deadline = performance.now() + dispositionDeadlineMs;
    const incomplete = new PollError('IMAP_DISPOSITION');
    const disconnect = () => client.close();
    const assertActive = () => {
      signal.throwIfAborted();
      if (performance.now() >= deadline) throw incomplete;
    };
    return this.db.transaction(async ({client: connection}) => {
      // The scheduler fence spans the IMAP command. Check that the handler has
      // retained its lease before sending the command to the mailbox.
      const {rowCount} = await connection.query(`SELECT 1 FROM mail_inbox_handlers h JOIN projects p ON p.id=h.project_id
        WHERE ${liveLease} AND ${activeProject}`, [handler.id, handler.leaseId]);
      if (!rowCount) return false;
      const timer = setTimeout(disconnect, deadline - performance.now());
      connection.once('error', disconnect).once('end', disconnect);
      try {
        if (!await moveOrFlag(client, uid, destination, folders, assertActive).catch(() => false)) throw incomplete;
        return true;
      } finally {
        clearTimeout(timer);
        connection.off('error', disconnect).off('end', disconnect);
      }
    });
  }

  private async read(handler: InboxLease, client: Imap, current: IncomingUid) {
    const uidMode = {uid:true};
    try {
      const metadata = await client.fetchOne(String(current.uid), {size:true}, uidMode);
      if (!metadata) return undefined;
      if (metadata.size !== undefined && metadata.size > maxRawMailBytes)
        return await this.messages.recordFailure(handler, current, 'MAIL_TOO_LARGE');
      // A bounded partial FETCH and a protocol literal limit protect even when
      // the server reports a smaller RFC822.SIZE than the body it transmits.
      if (!await this.active(handler)) return null;
      const email = await client.fetchOne(String(current.uid), {source:{start:0,maxLength:maxRawMailBytes + 1}}, uidMode);
      if (!email) return undefined;
      if (!email.source) return await this.messages.recordFailure(handler, current, 'MAIL_MALFORMED');
      if (email.source.length > maxRawMailBytes) return await this.messages.recordFailure(handler, current, 'MAIL_TOO_LARGE');
      return await this.messages.process(handler, current, email.source);
    } catch (error) {
      if (!tooLarge(error)) throw error;
      return this.messages.recordFailure(handler, current, 'MAIL_TOO_LARGE');
    }
  }

  private async acknowledge(handler: InboxLease, message: IncomingUid) {
    const {rowCount} = await this.db.transaction(({client}) => client.query(`UPDATE mail_inbox_handlers h
      SET uid_validity=$3,acknowledged_uid=$4,lease_until=clock_timestamp()+interval '60 seconds'
      FROM projects p WHERE p.id=h.project_id AND ${liveLease} AND ${activeProject}`,
      [handler.id, handler.leaseId, message.validity, message.uid],
    ));
    return !!rowCount;
  }

  private async finish(handler: InboxLease, code: ConnectionCode, more: boolean) {
    const success = code === 'IMAP_OK';
    const backoff = Math.min(3600, handler.intervalSeconds * 2 ** Math.min(6, handler.failures));
    const pollDelay = success ? (more ? 1 : handler.intervalSeconds) : backoff;
    const finished = await this.db.transaction(async ({client}) => {
      const {rowCount} = await client.query(
        `UPDATE mail_inbox_handlers h SET lease_id=NULL,lease_until=NULL,
         failures=CASE WHEN $3 THEN 0 ELSE h.failures+1 END,
         next_poll_at=CASE WHEN $4::uuid IS NULL OR NOT $3 THEN clock_timestamp()+$5::int*interval '1 second' ELSE h.next_poll_at END,
         next_check_at=CASE WHEN $4::uuid IS NOT NULL THEN clock_timestamp()+$6::int*interval '1 second' ELSE h.next_check_at END,
         check_id=CASE WHEN $4::uuid IS NOT NULL THEN NULL ELSE h.check_id END
         FROM projects p WHERE p.id=h.project_id AND ${liveLease} AND ${activeProject}`,
        [handler.id, handler.leaseId, success, handler.checkId, pollDelay, success ? defaultCheckInterval : Math.max(defaultCheckInterval, backoff)],
      );
      if (!rowCount) return false;
      if (!success || handler.checkId || handler.failures)
        await client.query(
          `INSERT INTO mail_inbox_logs(id,handler_id,kind,status,code)
           VALUES(coalesce($1,gen_random_uuid()),$2,'connection',$3,$4)`,
          [handler.checkId, handler.id, success ? 'success' : 'error', code],
        );
      return true;
    });
    if (!finished) await this.release(handler);
  }
}
