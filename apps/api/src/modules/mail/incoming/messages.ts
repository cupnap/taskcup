import { Inject, Injectable } from '@nestjs/common';
import {mailReplyAudience} from '../comment-access';
import { createHash } from 'node:crypto';
import { mailAddressSchema, type Actor, type MailHandlerLog, type MailHandlerView } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { AccessService, ApiError, Database } from '../../../core';
import {lockIssueConfiguration, lockProjectIssueConfiguration} from '../../../core/issue-configuration';
import {currentComponentDefault} from '../../components';
import { IssueActivity, IssueAttachments, Issues, registerIssueExtension, type OmittedMailUpload, type SelectMailUploads } from '../../issues';
import { MailSettings } from '../settings';
import {mailTranslator, type MailLanguage} from '../messages';
import { deliveryId, verifyMailToken } from '../tokens';
import { senderAuthentication } from './authentication';
import { IncomingMailError, parseIncomingMail, type ParsedMail } from './parser';
import { componentOptions } from './settings';

type Status = MailHandlerLog['status'];
type Code = MailHandlerLog['code'];
type Connection = Pick<PoolClient, 'query'>;

export type InboxLease = Omit<MailHandlerView, 'passwordConfigured'> & {
  leaseId: string;
  inboxVersion: string;
  uidValidity: string | null;
  acknowledgedUid: string;
  failures: number;
  checkId: string | null;
};
export type IncomingUid = {validity: string; uid: number};

type Outcome = {status: Status; code: Code; issueId?: string};
type DispatchResult = Status | 'stage' | 'stage-original' | null;
type Person = Actor & MailLanguage & {external: boolean};

const automatic = {status: 'ignored', code: 'MAIL_AUTOMATIC'} as const;
const denied = {status: 'rejected', code: 'MAIL_FORBIDDEN'} as const;
const invalidReply = {status: 'rejected', code: 'MAIL_REPLY_INVALID'} as const;
const unknown = {status: 'rejected', code: 'MAIL_SENDER'} as const;
const noReply = {status: 'rejected', code: 'MAIL_NO_REPLY'} as const;
const busy = {status: 'rejected', code: 'MAIL_RATE_LIMIT'} as const;
const empty = {status: 'rejected', code: 'MAIL_EMPTY'} as const;
const malformed = {status: 'error', code: 'MAIL_MALFORMED'} as const;
const attachmentFailed = {status: 'error', code: 'MAIL_ATTACHMENT'} as const;
const processFailed = {status: 'error', code: 'MAIL_PROCESSING'} as const;
const attachmentWarnings = {
  disabled: 'MAIL_ATTACHMENTS_DISABLED',
  tooLarge: 'MAIL_ATTACHMENT_TOO_LARGE',
} as const;
const escapeMailText = (value: string) => value.replace(/[\\\[\]<>`*_]/g, '\\$&');

function fitsWithNotes(body: string, notes: string[], limit: number) {
  return body.length + (notes.length ? notes.join('\n\n').length + 2 : 0) <= limit;
}

function withAttachmentNotes(body: string, notes: string[], limit: number) {
  if (!notes.length) return bounded(body, limit);
  const suffix = notes.join('\n\n');
  const text = bounded(body, Math.max(0, limit - suffix.length - 2));
  return text ? text + '\n\n' + suffix : suffix;
}

const attachmentNotes = (skipped: OmittedMailUpload[], translate: ReturnType<typeof mailTranslator>) =>
  Object.entries(attachmentWarnings).flatMap(([reason, code]) => {
    const files = skipped.filter(file => file.reason === reason).map(file => escapeMailText(file.name));
    if (!files.length) return [];
    const prefix = translate('incoming.attachments');
    const cause = translate('incoming.' + reason);
    return [{code, text: escapeMailText(bounded(prefix + ' ' + cause, 640)) + ' — ' + files.join(', ')}];
  });

const badAuthentication = {status: 'rejected', code: 'MAIL_AUTHENTICATION'} as const;

function messageHash(source: Buffer, messageId: string | null) {
  return createHash('sha256').update(messageId ? 'id\0' : 'source\0').update(messageId ?? source).digest();
}

const senderHash = (handlerId: string, address: string) =>
  createHash('sha256').update(handlerId + '\0' + address).digest();
const ownMessage = (mail: ParsedMail) => mail.messageId && deliveryId(mail.messageId);

function bounded(value: string, max: number) {
  const cut = value.slice(0, max);
  return cut.replace(/[\ud800-\udbff]$/u, '').trimEnd();
}

registerIssueExtension({
  key: 'mailAuthorEmail',
  async present(issues, _actor, client) {
    const {rows} = await client.query<{issue_id:string; email:string}>(
      'SELECT issue_id,email FROM mail_issue_authors WHERE issue_id=ANY($1::uuid[])', [issues.map(issue => issue.id)],
    );
    return new Map(rows.map(row => [row.issue_id, row.email]));
  },
});

@Injectable()
export class IncomingMessages {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(Issues) private readonly issues: Issues,
    @Inject(IssueActivity) private readonly activity: IssueActivity,
    @Inject(IssueAttachments) private readonly attachments: IssueAttachments,
    @Inject(MailSettings) private readonly signing: MailSettings,
  ) {}

  private identity(handler: InboxLease, message: IncomingUid) {
    return [handler.id, handler.inboxVersion, message.validity, message.uid];
  }

  private async previous(client: Connection, handler: InboxLease, message: IncomingUid) {
    const {rows:[row]} = await client.query<{status:Status}>(
      'SELECT status FROM mail_inbox_receipts WHERE handler_id=$1 AND inbox_version=$2 AND uid_validity=$3 AND uid=$4',
      this.identity(handler, message),
    );
    return row?.status;
  }

  private async lockLease(client: Connection, handler: InboxLease) {
    await this.access.lockProjectArchive(client, handler.projectId);
    const {rows: [live]} = await client.query<{componentId: string | null}>(
      `SELECT h.component_id AS "componentId" FROM mail_inbox_handlers h JOIN projects p ON p.id=h.project_id
       WHERE h.id=$1 AND h.lease_id=$2 AND h.lease_until>clock_timestamp()
         AND NOT p.archived AND p.trashed_at IS NULL FOR UPDATE OF h`,
      [handler.id, handler.leaseId],
    );
    return live;
  }

  private async duplicate(client: Connection, handler: InboxLease, hash: Buffer | null) {
    if (!hash) return false;
    return !!(await client.query('SELECT 1 FROM mail_inbox_receipts WHERE handler_id=$1 AND message_hash=$2', [handler.id, hash])).rowCount;
  }

  private async finish(client: Connection, handler: InboxLease, message: IncomingUid,
    outcome: Outcome, hash: Buffer | null, from: Buffer | null = null, warnings: Code[] = []) {
    await client.query(
      `INSERT INTO mail_inbox_receipts(handler_id,inbox_version,uid_validity,uid,message_hash,sender_hash,status)
       VALUES($1,$2,$3,$4,$5,$6,$7)`, [...this.identity(handler, message), hash, from, outcome.status],
    );
    await client.query(
      `INSERT INTO mail_inbox_logs(handler_id,kind,status,code,issue_id,sender_authenticated)
       SELECT $1,'message',$2,code,$4,$5 FROM unnest($3::text[]) code`,
      [handler.id, outcome.status, [outcome.code, ...warnings], outcome.issueId ?? null,
        outcome.status === 'success' ? handler.requireAuthentication : null],
    );
    return outcome.status;
  }

  recordFailure(handler: InboxLease, message: IncomingUid, code: 'MAIL_TOO_LARGE'|'MAIL_MALFORMED') {
    return this.recordOutcome(handler, message, {status: 'error', code}, null);
  }

  private recordOutcome(handler: InboxLease, message: IncomingUid, outcome: Outcome, hash: Buffer | null) {
    return this.db.transaction(async ({client}) => {
      if (!await this.lockLease(client, handler)) return null;
      const previous = await this.previous(client, handler, message);
      if (previous) return previous;
      if (await this.duplicate(client, handler, hash))
        return this.finish(client, handler, message, {status: 'ignored', code: 'MAIL_DUPLICATE'}, null);
      return this.finish(client, handler, message, outcome, hash);
    });
  }

  receipt(handler: InboxLease, message: IncomingUid) {
    return this.previous(this.db.pool, handler, message);
  }

  async process(handler: InboxLease, message: IncomingUid, source: Buffer) {
    let mail: ParsedMail;
    try {
      mail = await parseIncomingMail(source);
    } catch (error) {
      return this.recordFailure(handler, message, error instanceof IncomingMailError ? error.code : malformed.code);
    }
    const hash = messageHash(source, mail.messageId);
    if (mail.automatic || ownMessage(mail)) return this.recordOutcome(handler, message, automatic, hash);
    if (!senderAuthentication(mail, handler.requireAuthentication, handler.authservId))
      return this.recordOutcome(handler, message, badAuthentication, hash);
    if (!mail.from || !mailAddressSchema.safeParse(mail.from).success)
      return this.recordOutcome(handler, message, unknown, hash);
    if (mail.attachments.length > 20)
      return this.recordOutcome(handler, message, attachmentFailed, hash);
    const from = mail.from;
    try {
      // Only eligible senders reach the file store. The write rechecks the same
      // authority and mailbox lease after staging, inside the receipt transaction.
      const eligibility = await this.dispatch(handler, message, mail, from, hash);
      if (eligibility !== 'stage' && eligibility !== 'stage-original') return eligibility;
      const stage = (original: boolean) => this.attachments.withBuffers(
        original ? [...mail.attachments, {name: 'original-message.eml', content: source}] : mail.attachments,
        select => this.dispatch(handler, message, mail, from, hash, select, original),
      );
      const outcome = await stage(eligibility === 'stage-original');
      // A new size limit or a warning can make a previously fitting description too long.
      return outcome === 'stage-original' ? await stage(true) : outcome;
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.getStatus() === 413) return this.recordOutcome(handler, message, attachmentFailed, hash);
        if ([401,403,404].includes(error.getStatus())) return this.recordOutcome(handler, message, denied, hash);
      }
      return this.recordOutcome(handler, message, processFailed, hash);
    }
  }

  private dispatch(handler: InboxLease, message: IncomingUid, mail: ParsedMail, from: string, hash: Buffer, select?: SelectMailUploads, originalStaged = false) {
    return this.db.transaction(async (tx): Promise<DispatchResult> => {
      const {client} = tx;
      if (handler.createIssue) {
        await lockIssueConfiguration(client);
        await lockProjectIssueConfiguration(client, handler.projectId);
      }
      await this.access.lockPermissionChanges(client, 'shared');
      const live = await this.lockLease(client, handler);
      if (!live) return null;
      const previous = await this.previous(client, handler, message);
      if (previous) return previous;
      if (await this.duplicate(client, handler, hash))
        return this.finish(client, handler, message, {status: 'ignored', code: 'MAIL_DUPLICATE'}, null);
      const sender = senderHash(handler.id, from);
      const {rows: [rate]} = await client.query<{count:number}>(
        `SELECT count(*)::int AS count FROM mail_inbox_receipts WHERE handler_id=$1 AND sender_hash=$2
         AND at>clock_timestamp()-interval '1 hour'`, [handler.id, sender],
      );
      if (rate!.count >= handler.senderLimitPerHour) return this.finish(client, handler, message, busy, hash);
      const target = await this.replyTarget(client, handler, mail);
      if (target.error) return this.finish(client, handler, message, target.error, hash, sender);
      const person = await this.actor(client, handler, from, !!target.id);
      if (!person) return this.finish(client, handler, message, unknown, hash, sender);
      const {overlay, ...actor} = person;
      const translate = mailTranslator({language: actor.language, overlay});
      const localNote = (key: string) => escapeMailText(bounded(translate('incoming.' + key), 320));
      let outcome: Outcome;
      const {projectId} = handler;
      const limit = 20_000;
      const uploads = select && await select(tx);
      const warnings = attachmentNotes(uploads?.skipped ?? [], translate);
      const notes = warnings.map(warning => warning.text);
      if (target.id) {
        const scope = {issueId: target.id, projectId};
        if (!(await this.access.can(actor, 'issue.comment', scope, client)))
          return this.finish(client, handler, message, denied, hash, sender);
        const locked = await client.query(`SELECT FROM issues WHERE id=$1 AND project_id=$2
          AND archived_at IS NULL AND deleted_at IS NULL FOR UPDATE`,[target.id,projectId]);
        const audience = locked.rowCount && await mailReplyAudience(client,target.deliveries,target.id,actor.id);
        if (!audience || (audience.visibility && mail.attachments.length))
          return this.finish(client, handler, message, denied, hash, sender);
        if (uploads?.names.length && !(await this.access.can(actor, 'issue.attach', scope, client)))
          return this.finish(client, handler, message, denied, hash, sender);
        if (mail.attachments.length && !uploads) return 'stage';
        const body = mail.body || (uploads?.names ?? []).map(escapeMailText).join('\n');
        if (!fitsWithNotes(body, notes, limit))
          notes.unshift(localNote('commentShortened'));
        const comment = withAttachmentNotes(body, notes, limit);
        if (!comment) return this.finish(client, handler, message, empty, hash, sender);
        await this.activity.addComment(actor, {id: target.id}, {body: comment,...audience}, tx);
        outcome = {status: 'success', code: 'MAIL_COMMENTED', issueId: target.id};
      } else {
        if (!handler.createIssue) return this.finish(client, handler, message, noReply, hash, sender);
        if (!(await this.access.can(actor, 'issue.create', {projectId}, client)))
          return this.finish(client, handler, message, denied, hash, sender);
        // A merge or archive can update the default while IMAP holds the lease.
        const componentId = live.componentId && await currentComponentDefault(client, projectId, live.componentId);
        const component = componentId ? (await componentOptions(client, projectId, componentId, handler.issueTypeId))[0] : null;
        if (componentId && !component)
          return this.finish(client, handler, message, processFailed, hash, sender);
        const truncated = !fitsWithNotes(mail.body, notes, limit);
        if (truncated && !originalStaged) return 'stage-original';
        if (mail.attachments.length && !uploads) return 'stage';
        if (truncated) {
          const originalSaved = uploads?.names.includes('original-message.eml') &&
            !uploads.skipped.some(file => file.name === 'original-message.eml');
          const omitted = localNote('descriptionShortened');
          const original = localNote('originalAttached');
          notes.unshift(originalSaved ? omitted + ' ' + original : omitted);
        }
        const issue = await this.issues.createInTransaction(tx, actor, projectId, {
          title: bounded(mail.subject, 255) || bounded(translate('incoming.noSubject'), 255),
          description: withAttachmentNotes(mail.body, notes, limit), typeId: handler.issueTypeId ?? undefined,
          ...(component && {extensions: component.kind === 'native'
            ? {components: [component.id]}
            : {customFields: {[component.fieldId]: component.valueId}}}),
        }, uploads && (async issueId => { await uploads.add(actor, issueId); }));
        if (actor.external) await client.query('INSERT INTO mail_issue_authors(issue_id,email) VALUES($1,$2)', [issue.id, from]);
        outcome = {status: 'success', code: 'MAIL_CREATED', issueId: issue.id};
      }
      if (uploads && target.id) await uploads.add(actor, target.id);
      return this.finish(client, handler, message, outcome, hash, sender, warnings.map(warning => warning.code));
    });
  }

  private async actor(client: Connection, handler: InboxLease, address: string, reply: boolean): Promise<Person | null> {
    const {rows:[user]} = await client.query<Omit<Person,'sessionId'|'external'> & {ready:boolean}>(
      `SELECT u.id,u.sysadmin,localization_user_language(coalesce(u.language_preference,u.language),u.language_inherited) AS language,
        localization_mail_pack(localization_user_language(coalesce(u.language_preference,u.language),u.language_inherited)) AS overlay,
        (u.status='active' AND NOT u.service_account AND v.user_id IS NOT NULL) AS ready
       FROM users u LEFT JOIN mail_verified_addresses v ON v.user_id=u.id AND lower(v.email)=u.email
       WHERE u.email=$1 FOR SHARE OF u`, [address],
    );
    if (user) return user.ready ? {...user, sessionId: '', external: false} : null;
    if (reply || !handler.createIssue || handler.unknownSender !== 'serviceAccount' || !handler.serviceAccountId) return null;
    const {rows:[service]} = await client.query<Omit<Person,'sessionId'|'external'>>(
      `SELECT u.id,u.sysadmin,localization_user_language(coalesce(u.language_preference,u.language),u.language_inherited) AS language,
        localization_mail_pack(localization_user_language(coalesce(u.language_preference,u.language),u.language_inherited)) AS overlay
       FROM users u
       WHERE u.id=$1 AND u.active AND u.service_account FOR SHARE OF u`, [handler.serviceAccountId],
    );
    return service ? {...service, sessionId: '', external: true} : null;
  }

  private async replyTarget(client: Connection, handler: InboxLease, mail: ParsedMail): Promise<{id:string; deliveries:string[]; error?:never} | {id?:never; error?:Outcome}> {
    const at = handler.address.lastIndexOf('@');
    const prefix = handler.address.slice(0, at) + '+';
    const domain = handler.address.slice(at + 1);
    const tokenRecipients = mail.to.filter(address => {
      const split = address.lastIndexOf('@');
      return split > 0 && address.slice(split + 1).toLowerCase() === domain &&
        address.slice(0, split).toLowerCase().startsWith(prefix);
    });
    const references = mail.references.flatMap(reference => deliveryId(reference) ?? []);
    let ids: string[];
    if (tokenRecipients.length) {
      const key = await this.signing.signingKey(client);
      const decoded = tokenRecipients.map(recipient => verifyMailToken(recipient.slice(prefix.length, recipient.lastIndexOf('@')), 'reply', key));
      if (decoded.some(id => !id) || new Set(decoded).size !== 1) return {error: invalidReply};
      ids = [decoded[0]!];
    } else ids = references;
    if (!ids.length) return {};
    if (!handler.commentOnReply) return {error: noReply};
    const {rows} = await client.query<{id:string; issue_id:string|null; project_id:string|null}>(
      `SELECT d.id,d.issue_id,i.project_id FROM unnest($1::uuid[]) WITH ORDINALITY refs(id,position)
       JOIN mail_delivery d ON d.id=refs.id
       LEFT JOIN issues i ON i.id=d.issue_id AND i.deleted_at IS NULL
       WHERE d.state IN ('sending','sent','uncertain') ORDER BY refs.position`, [[...new Set([...ids,...references])]],
    );
    const notice = rows.find(row => ids.includes(row.id));
    if (!notice?.issue_id || notice.project_id !== handler.projectId) return {error: denied};
    return {id:notice.issue_id,deliveries:rows.map(({id})=>id)};
  }
}
