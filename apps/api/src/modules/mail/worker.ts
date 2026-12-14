import {randomUUID} from 'node:crypto';
import {siteBaseUrl} from '../../core/site-settings';
import {claimMailDelivery, mailDeliveryWork, mailQueueWorkSql, nextMailDueSql} from './delivery-claims';
import {MailNotices, verifiedNoticeRecipient} from './notices';
import { DiagnosticJobs } from '../../core/diagnostics/jobs';
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import type {PoolClient} from 'pg';
import { AccessService, Database } from '../../core';
import { BackgroundPoll } from '../../core/background-poll';
import type { MailDeliveryError } from '@taskcup/shared';
import { MailSettings, type SmtpSettings } from './settings';
import { MailTemplates } from './templates';
import { composeMime, openSmtp, smtpResponseCode, SmtpOpenError, type SmtpSession } from './smtp';
import { renderMail } from './template';
import { mailToken, messageId, replyMailbox } from './tokens';
import { IssueActivity } from '../issues';
import { summarizeMailItems } from './summaries';
import { MailHandlers } from './incoming/settings';
import type { MailItem } from './enqueue';
import { MailVerification } from './verification';
import { eligibleSecurityDelivery, MailSecurity } from './security';
import {readableShare, renderShare} from './work-item-share';
import {isCommentMail, mailReplyAudience, privateMailContext, visibleMailComments} from './comment-access';
import { lockNotificationState, publishNotificationChange } from '../notifications';
import {mailRecipient, type Person} from './recipient';

type Job = {
  id: string; user_id: string; test_to: string|null; issue_id: string|null; items: MailItem[];
  notice_template:string|null; notice_reference:string|null;
  digest: boolean; workItemShare: boolean; verify_address: boolean; security_kind: string|null; attempts: number; lease_id: string;
  recipient: Person | null;
};

const idlePollMs = 250;
const configuredIdleMs = 1000;
const smtpPollMs = 75;
const idleSmtpMs = 5000;
const smtpAdmission = "hashtext('mail.smtp.admission')";

@Injectable()
export class MailWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly workerId = randomUUID();
  private heartbeatTimer?: NodeJS.Timeout;
  private heartbeat?: Promise<void>;
  private present = false;
  private readonly stop = new AbortController();
  private readonly poll: BackgroundPoll;
  private unwatch?: () => void;
  private readonly deliveries = new Set<Promise<void>>();
  private readonly idleSmtp = new Map<SmtpSession,{revision:string; timeout:NodeJS.Timeout}>();

  private readonly diagnostic: ReturnType<DiagnosticJobs['register']>;

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(MailSettings) private readonly settings: MailSettings,
    @Inject(MailTemplates) private readonly templates: MailTemplates,
    @Inject(MailNotices) private readonly notices:MailNotices,
    @Inject(MailVerification) private readonly verification: MailVerification,
    @Inject(MailSecurity) private readonly security: MailSecurity,
    @Inject(MailHandlers) private readonly handlers: MailHandlers,
    @Inject(IssueActivity) private readonly activity: IssueActivity,
    @Inject(DiagnosticJobs) jobs: DiagnosticJobs,
  ) {
    this.diagnostic = jobs.register(mailDeliveryWork);
    this.poll = new BackgroundPoll(() => this.tick(), {
      idle:{initialMs:idlePollMs,maxMs:5000},
      diagnostic:this.diagnostic,
      onError:() => {
        Logger.warn('Mail queue iteration failed', MailWorker.name);
        return 2000;
      },
    });
  }

  onApplicationBootstrap() {
    this.scheduleHeartbeat(0);
    this.unwatch = this.db.onWork(mailDeliveryWork, () => this.poll.wake());
    this.poll.start();
  }

  async onModuleDestroy() {
    this.stop.abort();
    this.unwatch?.();
    clearTimeout(this.heartbeatTimer);
    for (const [smtp,idle] of this.idleSmtp) {
      clearTimeout(idle.timeout);
      smtp.close();
    }
    this.idleSmtp.clear();
    await this.poll.stop();
    await Promise.allSettled(this.deliveries);
    await this.heartbeat;
    if (this.present) {
      await this.db.pool.query('DELETE FROM mail_delivery_workers WHERE id=$1',[this.workerId]).catch(() => {
        Logger.warn('Mail worker presence could not be removed', MailWorker.name);
      });
    }
    this.diagnostic.remove();
  }

  wake() {
    this.poll.wake();
  }

  private takeIdleSmtp(revision: string) {
    for (const [session,idle] of this.idleSmtp) {
      clearTimeout(idle.timeout);
      this.idleSmtp.delete(session);
      if (idle.revision === revision) return session;
      session.close();
    }
  }

  private keepIdleSmtp(session: SmtpSession, revision: string, workerBatch:number) {
    if (this.stop.signal.aborted || this.idleSmtp.size >= workerBatch) {
      session.close();
      return;
    }
    const timeout = setTimeout(() => {
      this.idleSmtp.delete(session);
      session.close();
    },idleSmtpMs);
    timeout.unref();
    this.idleSmtp.set(session,{revision,timeout});
  }

  private scheduleHeartbeat(delay=2000) {
    if (this.stop.signal.aborted) return;
    this.heartbeatTimer = setTimeout(() => {
      this.heartbeat = this.renewWorkerPresence().catch(() => {
        Logger.warn('Mail worker presence could not be renewed', MailWorker.name);
      }).then(() => this.scheduleHeartbeat());
    },delay);
    this.heartbeatTimer.unref();
  }

  private async renewWorkerPresence() {
    await this.db.pool.query(`INSERT INTO mail_delivery_workers(id,alive_until)
      VALUES ($1,statement_timestamp()+interval '6 seconds')
      ON CONFLICT(id) DO UPDATE SET alive_until=excluded.alive_until`,[this.workerId]);
    this.present = true;
  }

  private async recoverExpiredLeases() {
    await this.db.pool.query(`UPDATE mail_delivery SET
       state=CASE WHEN state='sending' THEN 'uncertain' ELSE 'retry' END,
       last_error=CASE WHEN state='sending' THEN 'MAIL_ACK_UNKNOWN' ELSE 'MAIL_PREPARATION' END,
       completed_at=CASE WHEN state='sending' THEN clock_timestamp() END,lease_id=NULL,lease_until=NULL,claim_worker_id=NULL
       WHERE state IN ('preparing','sending') AND (
         lease_until<=statement_timestamp() OR (
           state='preparing' AND claim_worker_id IS NOT NULL AND NOT EXISTS (
             SELECT 1 FROM mail_delivery_workers worker
             WHERE worker.id=mail_delivery.claim_worker_id AND worker.alive_until>statement_timestamp()
           )
         )
       )`);
  }

  private async tick() {
    await this.heartbeat;
    const {rows:[ready]} = await this.db.pool.query<{
      revision:string|null;work:boolean;workerBatch:number;ownerInFlight:number;waitMs:number|null;recoverMs:number|null;
    }>(`
      WITH readiness AS MATERIALIZED (
        SELECT s.revision,l.worker_batch AS "workerBatch",l.owner_in_flight AS "ownerInFlight",s.retry_after,
          s.revision IS NOT NULL AND ${mailQueueWorkSql()} AS queue_work
        FROM mail_delivery_limits l LEFT JOIN mail_smtp s ON s.singleton=l.singleton WHERE l.singleton
      ), recovery AS (
        SELECT min(least(d.lease_until,CASE WHEN d.state='preparing' AND d.claim_worker_id IS NOT NULL
          THEN coalesce(w.alive_until,'-infinity') END)) AS next_at
        FROM mail_delivery d LEFT JOIN mail_delivery_workers w ON w.id=d.claim_worker_id
        WHERE d.state IN ('preparing','sending')
      ) SELECT revision,"workerBatch","ownerInFlight",
        queue_work AND (retry_after IS NULL OR retry_after<=statement_timestamp()) AS work,
        ceil((extract(epoch FROM CASE WHEN queue_work THEN retry_after
          WHEN revision IS NOT NULL THEN greatest(retry_after,${nextMailDueSql()}) END)
           -extract(epoch FROM statement_timestamp()))*1000)::float8 AS "waitMs",
        ceil((extract(epoch FROM recovery.next_at)-extract(epoch FROM statement_timestamp()))*1000)::float8 AS "recoverMs"
        FROM recovery LEFT JOIN readiness ON true`);
    const recoverMs = ready?.recoverMs ?? Infinity;
    if (recoverMs<=0) {
      await this.recoverExpiredLeases();
      return 0;
    }
    this.settings.invalidateTransport(ready?.revision ?? undefined);
    if (!ready?.revision) return recoverMs===Infinity ? 'idle' as const : {idleUntil:Math.min(recoverMs,configuredIdleMs)};
    if (this.deliveries.size>=ready.workerBatch || this.stop.signal.aborted) return idlePollMs;
    if (!ready.work) return {idleUntil:Math.min(ready.waitMs && ready.waitMs>0 ? ready.waitMs : Infinity,recoverMs,configuredIdleMs)};

    // One cluster-wide handshake at a time. Once AUTH succeeds, SMTP DATA
    // transfers run in parallel and the admission lock is available again.
    const connection = await this.db.pool.connect();
    let locked = false;
    let broken = false;
    const disconnected = () => { broken = true; };
    connection.on('error',disconnected);
    try {
      const {rows:[lock]} = await connection.query<{locked:boolean}>(`SELECT pg_try_advisory_lock(${smtpAdmission}) AS locked`);
      locked = !!lock?.locked;
      if (!locked) return smtpPollMs;
      const settings = await this.settings.transport();
      if (!settings || this.stop.signal.aborted) return idlePollMs;
      const job = await claimMailDelivery<Job>(connection,ready.ownerInFlight,this.workerId);
      if (!job) return idlePollMs;
      const person = job.recipient;
      const admitNotice = job.notice_template && this.notices.admission(job.notice_template);
      if (!person || (job.security_kind && !(await this.security.eligible(job.id,person.email))) ||
          (job.workItemShare && !await readableShare(this.db.pool,this.access,job.id,person.id,person.email)) ||
          (admitNotice && job.notice_reference && !await this.db.transaction(({client}) =>
            admitNotice({...person,sessionId:''},job.notice_reference!,client)))) {
        await this.finish(job, 'skipped');
        return 0;
      }
      let smtp: SmtpSession;
      try {
        smtp = await openSmtp(this.db.pool,settings,this.stop.signal,this.takeIdleSmtp(settings.revision));
      } catch (error) {
        const failure = error instanceof SmtpOpenError ? error : new SmtpOpenError('SMTP_UNAVAILABLE', false);
        if (!this.stop.signal.aborted) await this.pause(settings, failure);
        if (!failure.permanent && job.test_to && job.attempts >= 3) await this.finish(job, 'failed', failure.code);
        else await this.retry(job, failure.code);
        return idlePollMs;
      }
      try {
        if (settings.hasError) await connection.query(`UPDATE mail_smtp SET last_error=NULL,retry_after=NULL,permanent_failures=0
          WHERE revision=$1 AND last_error IS NOT NULL`, [settings.revision]);
      } catch (error) {
        smtp.close();
        throw error;
      }
      const delivery = this.deliver(job,settings,person,smtp,ready.workerBatch).catch(() => {
        Logger.warn('Mail queue could not record an outcome', MailWorker.name);
      }).finally(() => {
        this.deliveries.delete(delivery);
        this.wake();
      });
      this.deliveries.add(delivery);
      return 0;
    } finally {
      if (locked) {
        try { await connection.query(`SELECT pg_advisory_unlock(${smtpAdmission})`); }
        catch { broken = true; }
      }
      connection.off('error',disconnected);
      connection.release(broken);
    }
  }

  private pause(settings: SmtpSettings, failure: SmtpOpenError) {
    return this.db.transaction(async tx => {
      const {rows:[row]} = await tx.client.query<{failures:number}>(
        `UPDATE mail_smtp SET permanent_failures=permanent_failures+$2,
          last_error=CASE WHEN $2::int=0 AND permanent_failures>0 THEN last_error ELSE $3 END,
          retry_after=clock_timestamp()+CASE
            WHEN permanent_failures+$2>0 THEN least(3600,120 * power(2,least(5,permanent_failures+$2-1)))
            ELSE 5 END * interval '1 second'
        WHERE revision=$1 RETURNING permanent_failures AS failures`, [settings.revision, failure.permanent ? 1 : 0, failure.code]);
      if (!failure.permanent || row?.failures !== 1) return;
      const {rows: people} = await tx.client.query<{id:string; sysadmin:boolean}>(
        'SELECT id,sysadmin FROM users WHERE active AND NOT service_account');
      const recipients: string[] = [];
      for (const person of people)
        if (await this.access.can({...person,sessionId:''},'mail.admin')) recipients.push(person.id);
      if (!recipients.length) return;
      await lockNotificationState(tx,recipients);
      await tx.client.query(`WITH inserted AS (
        INSERT INTO notifications(user_id,system_notice,first_event_at,last_event_at)
        SELECT user_id,'mail.smtp.paused',statement_timestamp(),statement_timestamp()
        FROM notification_state WHERE user_id=ANY($1::uuid[]) RETURNING user_id)
        UPDATE notification_state s SET unread_count=s.unread_count+1 FROM inserted WHERE s.user_id=inserted.user_id`, [recipients]);
      publishNotificationChange(tx,recipients);
    });
  }

  private async deliver(job: Job, settings: SmtpSettings, person: Person, smtp: SmtpSession, workerBatch:number) {
    const admitNotice = job.notice_template && this.notices.admission(job.notice_template);
    let sent = false;
    let sending = false;
    let skipped = false;
    try {
      await smtp.send(job.test_to ?? person.email, async () => {
        const promote = (client:Pick<PoolClient,'query'>) => client.query(`UPDATE mail_delivery d SET state='sending',
          lease_until=clock_timestamp()+interval '60 seconds',
          recipient_at_attempt=CASE WHEN d.security_kind IS NULL AND NOT $5 THEN $4 END
          WHERE id=$1 AND lease_id=$2 AND state='preparing' AND EXISTS (SELECT 1 FROM mail_smtp WHERE revision=$3)
            AND (d.notice_template IS NULL OR ${verifiedNoticeRecipient('$4')})
            AND (d.security_kind IS NULL OR encode(sha256(convert_to($4,'UTF8')),'hex')=d.security_address_hash
              AND ${eligibleSecurityDelivery})`,
          [job.id, job.lease_id, settings.revision, job.test_to ?? person.email, job.workItemShare]);
        // The server accepted DATA. Render protected notices and promote the
        // lease under the same permission locks before emitting any MIME bytes.
        const notice = job.notice_template && this.notices.transactionalNotice(job.notice_template);
        const reference = job.notice_reference;
        if (notice && reference) {
          const mime = await this.db.transaction(async ({client}) => {
            await this.access.lockPermissionChanges(client,'shared');
            if (!(await client.query(`SELECT FROM mail_delivery d WHERE id=$1 AND ${verifiedNoticeRecipient('$2')}`,
              [job.id,person.email])).rowCount) return;
            const recipient = await mailRecipient(client,person.id,true);
            if (!recipient || recipient.email !== person.email) return;
            const message = await notice.render({...recipient,sessionId:''},reference,client);
            if (!message) return;
            const unsubscribe = notice.unsubscribe ? await this.noticeUnsubscribe(client,job.id,settings) : {};
            const content = await this.composeForRecipient(job,settings,{
              ...message,...unsubscribe,id:messageId(job.id),to:person.email,references:[],
            },client);
            this.stop.signal.throwIfAborted();
            if ((await promote(client)).rowCount !== 1) throw new Error('Mail delivery configuration changed');
            return content;
          });
          if (!mime) {
            skipped = true;
            throw new Error('Mail recipient is no longer eligible');
          }
          this.stop.signal.throwIfAborted();
          sending = true;
          return mime;
        }
        const prepared = await this.prepare(job, settings, person);
        if (!prepared) {
          skipped = true;
          throw new Error('Mail recipient is no longer eligible');
        }
        const {commentItems,issueTargets} = prepared;
        const mime = await this.composeForRecipient(job,settings,prepared);
        this.stop.signal.throwIfAborted();
        const promoted = admitNotice && job.notice_reference ? await this.db.transaction(async ({client}) => {
          await this.access.lockPermissionChanges(client,'shared');
          if (!await admitNotice({...person,sessionId:''},job.notice_reference!,client)) {
            skipped = true;
            return false;
          }
          return (await promote(client)).rowCount === 1;
        }) : job.security_kind==='sso-grace'?await this.db.transaction(async ({client})=>{
          if (!await this.security.mayReceiveGrace(client,job.user_id,true)) return false;
          return (await promote(client)).rowCount===1;
        }):job.workItemShare?await this.db.transaction(async ({client})=>{
          await this.access.lockPermissionChanges(client,'shared');
          if (job.issue_id) await client.query('SELECT id FROM issues WHERE id=$1 FOR SHARE',[job.issue_id]);
          if (!await readableShare(client,this.access,job.id,person.id,person.email)) {
            skipped = true;
            return false;
          }
          return (await promote(client)).rowCount===1;
        }):issueTargets?.length?await this.db.transaction(async ({client})=>{
          await this.access.lockPermissionChanges(client,'shared');
          const issueIds = issueTargets.map(({id})=>id);
          await client.query('SELECT id FROM issues WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE',[issueIds]);
          const current = await mailRecipient(client, person.id);
          if (!current || current.email !== person.email) {
            skipped = true;
            return false;
          }
          const visible = this.access.visibleIssueReferences({...current,sessionId:''},true,'target.id');
          const targets = '$'+(visible.values.length+1);
          const issues = await client.query(`SELECT i.id
            FROM jsonb_to_recordset(${targets}::jsonb) target(id uuid,"projectId" uuid,deleted boolean)
            JOIN LATERAL (${visible.sql}) i ON i.project_id=target."projectId" AND (i.deleted_at IS NOT NULL)=target.deleted`,
          [...visible.values,JSON.stringify(issueTargets)]);
          if (issues.rowCount !== issueIds.length ||
            (commentItems?.length && (await visibleMailComments(client,commentItems,person.id)).length !== commentItems.length)) return false;
          return (await promote(client)).rowCount===1;
        }):(await promote(this.db.pool)).rowCount===1;
        if (!promoted) throw new Error('Mail delivery configuration changed');
        this.stop.signal.throwIfAborted();
        sending = true;
        return mime;
      });
      await this.finish(job, 'sent');
      sent = true;
    } catch (error) {
      // SMTP cannot tell us whether a remote server accepted DATA if its final
      // response is lost. Retrying that case can deliver the message twice.
      const code = smtpResponseCode(error);
      const rejected = typeof code === 'number' && code >= 400 && code < 600;
      if (skipped) await this.finish(job, 'skipped');
      else if (sending && !rejected) await this.finish(job, 'uncertain', 'MAIL_ACK_UNKNOWN');
      else if ((rejected && code >= 500) || (job.test_to && job.attempts >= 3))
        await this.finish(job, 'failed', rejected ? 'MAIL_REJECTED' : 'MAIL_PREPARATION');
      else await this.retry(job, rejected ? 'MAIL_TEMPORARY' : 'MAIL_PREPARATION');
    } finally {
      if (sent) this.keepIdleSmtp(smtp,settings.revision,workerBatch);
      else smtp.close();
    }
  }

  private async composeForRecipient(job:Job,settings:SmtpSettings,message:Parameters<typeof composeMime>[1],
    client:Pick<PoolClient,'query'> = this.db.pool,
  ) {
    const format = job.test_to ? 'html' : await this.settings.recipientFormat(job.user_id,client);
    return composeMime(settings,{...message,html:format==='html' ? message.html : undefined});
  }

  private async noticeUnsubscribe(client:PoolClient,id:string,settings:SmtpSettings) {
    const origin = await siteBaseUrl(client);
    const key = origin.startsWith('https:') ? await this.settings.signingKey(client) : null;
    return {
      unsubscribe:key ? origin+'/api/mail/unsubscribe-notice/'+mailToken(id,'unsubscribe-notice',key) : undefined,
      unsubscribeMailbox:settings.unsubscribeAddress,
    };
  }

  private finish(job: Job, state: 'sent'|'skipped'|'failed'|'uncertain', error: MailDeliveryError|null = null) {
    return this.db.pool.query(`UPDATE mail_delivery SET state=$3,last_error=$4,completed_at=clock_timestamp(),
      lease_id=NULL,lease_until=NULL,claim_worker_id=NULL
      WHERE id=$1 AND lease_id=$2 AND state IN ('preparing','sending')`, [job.id, job.lease_id, state,error]);
  }

  private retry(job: Job, error: MailDeliveryError) {
    const delay = this.stop.signal.aborted ? 0 : Math.min(60, 2 ** Math.min(6, job.attempts));
    return this.db.pool.query(`UPDATE mail_delivery SET state='retry',last_error=$4,lease_id=NULL,lease_until=NULL,claim_worker_id=NULL,
      available_at=clock_timestamp()+$3 * interval '1 second'
      WHERE id=$1 AND lease_id=$2 AND state IN ('preparing','sending')`, [job.id, job.lease_id, delay,error]);
  }

  private async prepare(job: Job, settings: SmtpSettings, original: Person) {
    const person = await mailRecipient(this.db.pool, original.id, true);
    if (!person || person.email !== original.email) return;
    const {language, overlay, regionalFormats} = person;
    const groupInput = {language, overlay, regionalFormats, zone: supportedZone(person.zone), digest: job.digest};
    const id = messageId(job.id);
    if (job.test_to) return {
      id, to: job.test_to, references: [], ...renderMail({...groupInput, groups: [], test: true}),
    };

    if (job.verify_address) {
      const verification = await this.verification.message(job.id, person.email, groupInput);
      return verification ? {id, to: person.email, references: [], ...verification} : undefined;
    }
    if (job.security_kind) {
      const message = await this.security.message(job.id,person.email,groupInput);
      return message ? {id, to: person.email, references: [], ...message} : undefined;
    }
    if (job.workItemShare) {
      const share = await readableShare(this.db.pool,this.access,job.id,person.id,person.email);
      return share ? {id,to:person.email,references:[],...renderShare(share,groupInput)} : undefined;
    }
    if (job.notice_template && job.notice_reference) {
      const verified=await this.db.pool.query(`SELECT FROM mail_delivery d WHERE id=$1
        AND ${verifiedNoticeRecipient('$2')}`,[job.id,person.email]);
      if(!verified.rowCount)return;
      const actor = {id: person.id, sysadmin: person.sysadmin, language, sessionId: ''};
      const message=await this.notices.render(job.notice_template,job.notice_reference,actor,this.db.pool,groupInput);
      return message ? {id,to:person.email,references:[],...message} : undefined;
    }
    const [preferences,origin] = await Promise.all([this.settings.preferences(person.id),siteBaseUrl(this.db.pool)]);
    if (!preferences.enabled) return;
    const {rows: digest} = job.digest ? await this.db.pool.query<{item:MailItem}>(`
      SELECT detail.item FROM mail_digest_items d JOIN mail_source_events e ON e.digest_id=d.source_id
      CROSS JOIN LATERAL jsonb_array_elements(e.digest_items) detail(item)
      WHERE d.delivery_id=$1 AND detail.item->>'kind'=ANY(d.kinds)`, [job.id]) : {rows:[]};
    const items = [...job.items, ...digest.map(row => row.item)].filter(item => preferences.events[item.kind]);
    const commentItems = await visibleMailComments(this.db.pool,items.filter(isCommentMail),person.id);
    const allowed = new Set<MailItem>(commentItems);
    const {groups,templateItems,issueTargets} = await summarizeMailItems(
      this.db.pool, this.access, this.activity, {...person, sessionId: ''},
      items.filter(item => !item.commentId || allowed.has(item)), origin, job.digest,
    );
    if (!groups.length) return;
    const replyIssueId = groups.every(group => group.unavailable) ? null : job.issue_id;
    const {rows:[context]} = replyIssueId && job.items.some(item => item.commentId) ? await this.db.pool.query<{restricted:boolean}>(
      `SELECT (${privateMailContext('d')}) AS restricted FROM mail_delivery d WHERE d.id=$1`,[job.id],
    ) : {rows:[]};
    const projectId = replyIssueId ? job.items.find(item => item.issueId === replyIssueId)?.projectId : undefined;
    const [{rows:previous},replyAudience,template] = await Promise.all([
      replyIssueId && !context?.restricted ? this.db.pool.query<{id:string}>(
        `SELECT d.id FROM mail_delivery d WHERE d.user_id=$1 AND d.issue_id=$2 AND d.state='sent'
          AND NOT ${privateMailContext('d')} ORDER BY d.completed_at DESC,d.id DESC LIMIT 8`,[person.id,replyIssueId],
      ) : {rows:[]},
      replyIssueId && context?.restricted ? mailReplyAudience(this.db.pool,[job.id],replyIssueId,person.id) : {},
      this.templates.active(job.digest ? 'digest' : 'notification',language,templateItems),
    ]);
    const address = projectId && replyAudience && await this.handlers.replyAddress(projectId);
    const canUnsubscribe = origin.startsWith('https:');
    const key = canUnsubscribe || address ? await this.settings.signingKey() : null;
    const unsubscribe = canUnsubscribe && key ? origin + '/api/mail/unsubscribe/' + mailToken(person.id, 'unsubscribe', key) : undefined;
    const replyTo = address ? replyMailbox(address, job.id, key) : undefined;
    const replyHint = !!replyTo && (await this.verification.status(person.id)).verified;
    const {subject, text, html} = renderMail({...groupInput, groups, template, summary:!job.digest && groups.length > 1, replyHint, preferencesUrl: origin + '/profile#notifications'});
    const visibleIssueIds = new Set(issueTargets.map(({id})=>id));
    return {id, to: person.email, issueTargets, commentItems:commentItems.filter(item => visibleIssueIds.has(item.issueId)), references: previous.reverse().map(row => messageId(row.id)), replyTo, unsubscribe,
      unsubscribeMailbox: settings.unsubscribeAddress, subject, text, html: html};
  }
}

function supportedZone(zone: string) {
  try {
    new Intl.DateTimeFormat('en', {timeZone: zone});
    return zone;
  } catch { return 'UTC'; }
}
