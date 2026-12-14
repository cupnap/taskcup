import {Controller, Get, Header, Inject, Req} from '@nestjs/common';
import {
  defaultNotificationPreferences, fieldHelperQuerySchema, fieldHelperResultSchema, isReleaseNotification,
  isSprintNotification, issueKeySchema, notificationHelperInputSchema, notificationHelperResultSchema, notificationRuleKindSchema,
  pageResultSchema, screenOptionSchema, searchPageSchema, type Actor, type MailPreferences, type NotificationChange,
  type NotificationHelperResult, type NotificationPreferences,
} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService, ApiError, Database, parse, Require, UnscopedParams, resourceNotFound, type ActorRequest} from '../../core';
import {ApiAdditionalResponse, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {byName, queryPage} from '../../core/pagination';
import {registeredPerson} from '../../core/selectable-people';
import {IssueReader} from '../issues';
import {diagnoseField, fieldOwnerFilter} from './field-diagnostics';
import {configuredIssueNotificationKind, issueNotificationStakeholders} from './issue-stakeholders';
import {notificationRecipients, notificationRuleRecipients} from './recipients';
import {readableNotificationWorklog} from './targets';

const issueEvent = notificationRuleKindSchema.refine(value => value.startsWith('custom:') ||
  !(isSprintNotification(value as NotificationChange['kind']) || isReleaseNotification(value as NotificationChange['kind'])),
'Choose an issue event');
const notificationQuery = notificationHelperInputSchema.extend({event: issueEvent});
const worklogEvents = new Set(['worklogCreated', 'worklogUpdated', 'worklogDeleted']);

type Connection = Pick<PoolClient, 'query'>;
type AccountSettings = {
  active: boolean;
  serviceAccount: boolean;
  inApp: Partial<NotificationPreferences> | null;
  mailEnabled: boolean;
  mailEvents: Partial<MailPreferences['events']> | null;
  digest: MailPreferences['digest'] | null;
  timing: MailPreferences['timing'] | null;
  smtpAvailable: boolean;
  smtpPaused: boolean;
  defaultMuteOwnActions: boolean;
};

async function accountSettings(client: Connection, userId: string, actorId?: string): Promise<AccountSettings> {
  const {rows: [settings]} = await client.query<AccountSettings>(
    `SELECT u.active,u.service_account AS "serviceAccount",n.preferences AS "inApp",coalesce(m.enabled,false) AS "mailEnabled",
       m.events AS "mailEvents",m.digest,m.timing,s.singleton IS TRUE AS "smtpAvailable",
       coalesce(s.retry_after > statement_timestamp(),false) AS "smtpPaused",
       NOT (admin_site_setting('defaults')->>'notifyOwnChanges')::boolean AS "defaultMuteOwnActions"
     FROM users u LEFT JOIN notification_state n ON n.user_id=u.id
     LEFT JOIN mail_preferences m ON m.user_id=u.id LEFT JOIN mail_smtp s ON s.singleton
     WHERE u.id=$1 AND ${registeredPerson('u')} AND ($2::uuid IS NULL OR EXISTS (
       SELECT FROM users initiator WHERE initiator.id=$2 AND ${registeredPerson('initiator')}
     ))`,
    [userId, actorId ?? null],
  );
  if (!settings) throw resourceNotFound();
  return settings;
}

async function canReadWorklog(client: Connection, worklogId: string, issueId: string, projectId: string, userId: string) {
  const {rows: [decision]} = await client.query<{allowed: boolean}>(
    `SELECT ${readableNotificationWorklog('$1::uuid', 'FALSE', 'NULL', '$2', '$3', '$4')} AS allowed`,
    [worklogId, issueId, projectId, userId],
  );
  return decision?.allowed === true;
}

@Controller('admin/helpers')
@Require('notification.admin')
export class NotificationHelpersController {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(IssueReader) private readonly issues: IssueReader,
  ) {}

  private async readableIssue(actor: Actor, key: string, client: Connection) {
    try {
      const issue = await this.issues.findReadable(actor, {key}, client);
      await client.query('SELECT id FROM issues WHERE id=$1 FOR SHARE', [issue.id]);
      return await this.issues.findReadable(actor, {id: issue.id}, client);
    } catch (error) {
      if (error instanceof ApiError && error.getStatus() === 404) throw resourceNotFound();
      throw error;
    }
  }

  @Get('notifications')
  @Header('Cache-Control', 'private, no-store')
  @ApiResponse(notificationHelperResultSchema)
  @ApiAdditionalResponse(400, 404)
  notifications(@Req() req: ActorRequest, @ApiQuery(notificationQuery) raw: unknown): Promise<NotificationHelperResult> {
    const {issueKey, userId, actorId, event, mentioned, worklogId, publicWorklog} = parse(notificationQuery, raw);
    const worklog = worklogEvents.has(event);
    if (((worklogId || publicWorklog) && !worklog) || (worklogId && publicWorklog))
      throw new ApiError(400, 'INVALID_INPUT', 'Choose a specific worklog entry or a public one');
    return this.db.transaction(async ({client}) => {
      await this.access.lockPermissionChanges(client, 'shared');
      const issue = await this.readableIssue(req.actor, issueKey, client);
      const scope = {issueId: issue.id, projectId: issue.projectId};
      const source = await issueNotificationStakeholders(client, {...scope, actorId}, {includeArchived: true});
      if (!source) throw resourceNotFound();
      const settings = await accountSettings(client, userId, actorId);
      const customEventId = event.startsWith('custom:') ? event.slice('custom:'.length) : undefined;
      const originalKind = customEventId ? 'customEvent' : event as NotificationChange['kind'];
      const kind = worklog || ['resolved','closed','reopened','moved'].includes(originalKind)
        ? configuredIssueNotificationKind(source.rules,originalKind) : originalKind;
      if (customEventId && !(await client.query('SELECT FROM notification_custom_events WHERE id=$1 AND NOT archived', [customEventId])).rowCount)
        throw resourceNotFound();
      if (worklogId && !await canReadWorklog(client, worklogId, issue.id, issue.projectId, req.actor.id)) throw resourceNotFound();

      const matched = new Set<string>();
      const result = {issueKey: issue.key, scheme: {id: source.schemeId, name: source.schemeName}, timing: null};
      const blocked = (reason: Exclude<NotificationHelperResult['inApp'], 'eligible'>): NotificationHelperResult =>
        ({...result, matched: [...matched].sort(), inApp: reason, email: reason});
      if (!settings.active) return blocked('inactive');
      const readable = await this.access.readersOfIssue(scope, [userId], client, true);
      if (!readable.length) return blocked('cannotView');
      if (source.projectArchived || issue.archivedAt) return blocked('archived');
      if (worklogId && !await canReadWorklog(client, worklogId, issue.id, issue.projectId, userId)) return blocked('cannotView');
      await notificationRecipients(client, issue.projectId, source, [{kind, customEventId}], mentioned ? [userId] : [], undefined,
        (id, token) => { if (id === userId) matched.add(token.split(':')[0]!); });
      if (!matched.size) {
        const recipients = notificationRuleRecipients(source.rules,{kind,customEventId});
        return blocked((!actorId && recipients.includes('currentUser')) ||
          (kind === 'mentioned' && !mentioned && recipients.includes('mentioned')) ? 'contextNeeded' : 'notInScheme');
      }
      if (userId === actorId && (settings.inApp?.muteOwnActions ?? settings.defaultMuteOwnActions))
        return blocked('ownActionMuted');
      if (worklog && !worklogId && !publicWorklog) return blocked('contextNeeded');

      const defaultEnabled = defaultNotificationPreferences.events[kind];
      const email = !settings.mailEnabled || settings.serviceAccount ? 'mailDisabled'
        : !(settings.mailEvents?.[kind] ?? defaultEnabled) ? 'eventDisabled'
        : !settings.smtpAvailable ? 'smtpUnavailable'
        : settings.smtpPaused ? 'smtpPaused' : 'eligible';
      const timing = email === 'eligible' || email === 'smtpPaused'
        ? settings.digest === 'daily' ? 'daily' : settings.timing : null;
      return {...result, matched: [...matched].sort(),
        inApp: (settings.inApp?.events?.[kind] ?? defaultEnabled) ? 'eligible' : 'eventDisabled', email, timing};
    });
  }

  @Get('fields')
  @Require('customfields.global')
  @Header('Cache-Control', 'private, no-store')
  @ApiResponse(fieldHelperResultSchema)
  @ApiAdditionalResponse(400, 404)
  field(@Req() req: ActorRequest, @ApiQuery(fieldHelperQuerySchema) query: unknown) {
    const {issueKey, fieldId} = parse(fieldHelperQuerySchema, query);
    return this.db.transaction(async ({client}) => {
      await this.access.lockPermissionChanges(client, 'shared');
      const issue = await this.readableIssue(req.actor, issueKey, client);
      return diagnoseField(client, this.access, req.actor, issue, fieldId);
    });
  }

  @Get('fields/options/:key')
  @Require('customfields.global')
  @Header('Cache-Control', 'private, no-store')
  @UnscopedParams('key')
  @ApiResponse(pageResultSchema(screenOptionSchema))
  @ApiAdditionalResponse(400, 404)
  fields(@Req() req: ActorRequest, @ApiParam('key', issueKeySchema) rawKey: string, @ApiQuery(searchPageSchema) query: unknown) {
    const key = parse(issueKeySchema, rawKey);
    const page = parse(searchPageSchema, query);
    return this.db.transaction(async ({client}) => {
      await this.access.lockPermissionChanges(client, 'shared');
      const {projectId} = await this.readableIssue(req.actor, key, client);
      return queryPage<{id: string; name: string}>(this.db, {
        sql: `SELECT d.id,d.name FROM customfield_definitions d WHERE ${fieldOwnerFilter('$1')}
          AND ($2::text IS NULL OR strpos(lower(d.name),lower($2))>0)`,
        values: [projectId, page.q], cursorContext: JSON.stringify(['notification-helper-fields', projectId, page.q]),
      }, page, byName, client);
    });
  }
}
