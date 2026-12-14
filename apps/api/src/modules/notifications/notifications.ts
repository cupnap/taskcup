import {commentAudienceCte,commentIssueKeys,commentProjectKeys,commentSubjectKeys} from '../../core/comment-audience';
import { canReadBoardEvent } from '../boards';
import { Inject, Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import {
  defaultNotificationPreferences, notificationListSchema,
  type Actor, type Notification, type NotificationPreferences, type Page,
} from '@taskcup/shared';
import { AccessService, Database, parse } from '../../core';
import { resourceNotFound } from '../../core/errors';
import {siteDirectoryFilter} from '../../core/guest-access';
import { queryPage } from '../../core/pagination';
import { lockNotificationState, publishNotificationChange } from './delivery';
import {notificationCommentSql, readableNotificationWorklog} from './targets';
import { exportNotices, isExportNotice } from './export-notice';
import {backfillReady} from '../../core/backfill-readiness';
import {notificationDeliveryBackfill,notificationGroupsBackfill} from './comment-backfills';

const visibleChange = (item: string, viewer: string, keys: string, issue = 'n.issue_id') => notificationCommentSql(
  `(${item}->>'commentId')::uuid`,issue,viewer,`(${item}->'commentAccess')`,`(${item}->'commentNextAccess')`,keys,
  `(${item}->>'kind'='commentDeleted' OR (${item}->>'kind'='commentEdited' AND NOT EXISTS (
    SELECT FROM issue_comments c WHERE c.id=(${item}->>'commentId')::uuid AND c.issue_id=${issue} OFFSET 0
  )))`,true,
);
const groupChanges = (viewer: string, keys: string) => `FROM notification_changes h
  CROSS JOIN LATERAL jsonb_array_elements(h.changes) item
  WHERE h.notification_id=n.id AND ${visibleChange('item',viewer,keys)}`;

const hasCommentChanges = () => backfillReady(notificationGroupsBackfill) ? 'n.has_comment_changes' :
  `(n.has_comment_changes OR EXISTS (SELECT FROM notification_changes legacy
    WHERE legacy.notification_id=n.id AND jsonb_path_exists(legacy.changes,'$[*].commentId')))`;
const lastReadAt = () => backfillReady(notificationGroupsBackfill) ? 'n.last_read_at' : 'coalesce(n.last_read_at,n.read_at)';
const deliveredAt = () => backfillReady(notificationDeliveryBackfill) ? 'h.delivered_at' :
  'coalesce(h.delivered_at,(SELECT e.delivered_at FROM notification_events e WHERE e.id=h.event_id))';

const notificationAudience = (user: string, extra = '') => commentAudienceCte(user,`SELECT DISTINCT i.project_id
  FROM notifications n JOIN LATERAL (SELECT project_id FROM issues WHERE id=n.issue_id OFFSET 0) i ON TRUE
  WHERE n.user_id=${user} AND ${hasCommentChanges()} ${extra}`);

function notificationIssueAccess(access:AccessService,actor:Actor,issueId = 'n.issue_id') {
  const {sql,values} = access.visibleIssueReferences(actor,true,issueId);
  return {values,user:'$'+(values.length+1),predicate:`(${issueId} IS NULL OR EXISTS (SELECT FROM (${sql}) visible))`};
}

type Row = {id: string; issueId: string | null; lastEventAt: Date; read: boolean; sprintId: string | null; releaseVersionId: string | null;
  systemNotice: string | null; webhookId: string | null; accessRequestId: string | null};
type VisibleDetails = Pick<Notification, 'id' | 'issue' | 'sprint' | 'release' | 'webhook' | 'actor' | 'changes' | 'moreChanges'>;
type AccessRequestNotice = NonNullable<Notification['accessRequest']>;

@Injectable()
export class Notifications {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  list(actor: Actor, input: unknown): Promise<Page<Notification>> {
    const page = parse(notificationListSchema, input);
    return this.db.transaction(async ({client})=>{
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      return this.listPage(client,actor,page);
    });
  }

  private async listPage(client:PoolClient,actor:Actor,page:ReturnType<typeof notificationListSchema.parse>):Promise<Page<Notification>> {
    const {user,values,predicate} = notificationIssueAccess(this.access,actor);
    const groups = await queryPage<Row>(this.db, {
      with:`WITH ${notificationAudience(user)} `,
      sql: [`SELECT n.id,n.issue_id AS "issueId",n.last_event_at AS "lastEventAt",n.read_at IS NOT NULL AS read,
        n.sprint_id AS "sprintId",n.release_version_id AS "releaseVersionId",n.system_notice AS "systemNotice",
        n.webhook_id AS "webhookId",n.access_request_id AS "accessRequestId"
        FROM notifications n WHERE n.user_id=${user} AND NOT ${hasCommentChanges()} AND ${predicate}
        ${page.unread ? 'AND n.read_at IS NULL' : ''}`,
        `SELECT n.id,n.issue_id AS "issueId",v.last_event_at AS "lastEventAt",
          n.read_at IS NOT NULL OR coalesce(v.last_delivered_at<=${lastReadAt()},false) AS read,
          n.sprint_id AS "sprintId",n.release_version_id AS "releaseVersionId",n.system_notice AS "systemNotice",
          n.webhook_id AS "webhookId",n.access_request_id AS "accessRequestId"
        FROM notifications n JOIN LATERAL (SELECT project_id FROM issues WHERE id=n.issue_id OFFSET 0) i ON TRUE
        CROSS JOIN LATERAL (
          SELECT max(h.event_at) AS last_event_at,max(${deliveredAt()}) AS last_delivered_at ${groupChanges(user,commentProjectKeys('i.project_id'))}
        ) v WHERE n.user_id=${user} AND ${hasCommentChanges()} AND ${predicate} AND v.last_event_at IS NOT NULL
        ${page.unread ? `AND n.read_at IS NULL AND (${lastReadAt()} IS NULL OR v.last_delivered_at>${lastReadAt()})` : ''}`],
      values: [...values,actor.id],
      tupleCursor:true,
    }, page, {
      keys: [{column: 'lastEventAt', direction: 'desc',nulls:'first'}],
      id: {column: 'id', direction: 'desc',nulls:'first'},
    },client);
    if (!groups.items.length) return {items: [], nextCursor: groups.nextCursor};
    const hideGrace=groups.items.some(row=>row.systemNotice==='sso.domain.grace') &&
      !await this.access.can(actor,'sso.manage',{},client,'read');
    const owner = '$1';
    const {rows} = await client.query<VisibleDetails>(
      `WITH selected AS MATERIALIZED (
         SELECT n.id AS notification_id,n.actor_id,i.id,i.project_id,i.type_id,i.number,i.title,i.deleted_at
         FROM notifications n JOIN LATERAL (
           SELECT id,project_id,type_id,number,title,deleted_at FROM issues WHERE id=n.issue_id OFFSET 0
         ) i ON TRUE WHERE n.user_id=${owner} AND n.id=ANY($2::uuid[])
       ), audiences AS MATERIALIZED (
         SELECT project_id,permission_subjects(${owner},project_id,${actor.sysadmin}) AS subjects,
           ${commentSubjectKeys(owner,'project_id')} AS keys
         FROM (SELECT DISTINCT project_id FROM selected) projects
       )
       SELECT i.notification_id AS id,jsonb_strip_nulls(jsonb_build_object('key',p.key || '-' || i.number,'title',i.title,
         'deleted',CASE WHEN i.deleted_at IS NOT NULL THEN true END)) AS issue,
         jsonb_build_object('id',i.actor_id,'name',coalesce(u.name,'')) AS actor,
         coalesce(changes.items,'[]'::jsonb) AS changes,
         nullif(changes.more,0) AS "moreChanges"
       FROM selected i JOIN audiences a USING(project_id)
       JOIN projects p ON p.id=i.project_id
       LEFT JOIN users u ON u.id=i.actor_id
       CROSS JOIN LATERAL (
         WITH expanded AS (
           SELECT item.change->>'kind' AS kind,
             item.change->>'customEventId' AS custom_event_id,item.change->>'customEventName' AS custom_event_name,
             (SELECT jsonb_agg(field ORDER BY field) FROM jsonb_array_elements_text(item.change->'fields') field
              WHERE (field<>'team' OR ${siteDirectoryFilter(owner)}) AND (field NOT LIKE 'customFields.%' OR EXISTS (
                SELECT FROM customfield_definitions d WHERE d.id=CASE WHEN pg_input_is_valid(substr(field,14),'uuid')
                  THEN substr(field,14)::uuid END AND customfield_visible(d,i.project_id,i.type_id)
              ))) AS fields,
             CASE WHEN item.change->>'kind'<>'commentDeleted' THEN comment.id END AS comment_id,
             h.event_at,h.event_position,h.event_id,item.ordinality
           FROM notification_changes h
           CROSS JOIN LATERAL jsonb_array_elements(h.changes) WITH ORDINALITY AS item(change,ordinality)
           LEFT JOIN issue_comments comment ON comment.id=(item.change->>'commentId')::uuid AND comment.issue_id=i.id
           WHERE h.notification_id=i.notification_id
             AND (i.deleted_at IS NULL OR item.change->>'kind'='deleted')
             AND ${readableNotificationWorklog("(item.change->>'worklogId')::uuid", "(item.change->>'worklogRemoved')::boolean",
               "item.change->>'worklogRestriction'", 'i.id', 'i.project_id', owner, 'a.subjects')}
             AND ${visibleChange('item.change',owner,'a.keys','i.id')}
         ), unique_changes AS (
           SELECT DISTINCT ON (kind,fields,custom_event_id) *,
             count(*) OVER (PARTITION BY kind,fields,custom_event_id)::int AS times
           FROM expanded
           ORDER BY kind,fields,custom_event_id,event_at,event_position,event_id,ordinality
         ), preview AS (
           SELECT *,count(*) OVER ()::int AS total
           FROM unique_changes ORDER BY event_at,event_position,event_id,ordinality LIMIT 5
         )
         SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
                  'kind',preview.kind,'customEventId',preview.custom_event_id,'customEventName',preview.custom_event_name,'fields',(
                    SELECT jsonb_agg(left(field,128) ORDER BY ordinal)
                    FROM (
                      SELECT * FROM jsonb_array_elements_text(preview.fields) WITH ORDINALITY AS fields(field,ordinal)
                      LIMIT 16
                    ) fields
                  ),'fieldNames',(
                    SELECT jsonb_object_agg('customFields.' || d.id,d.name)
                    FROM jsonb_array_elements_text(preview.fields) fields(token)
                    JOIN customfield_definitions d ON d.id=CASE WHEN token ~
                      '^customFields[.][0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN substr(token,14)::uuid END
                    WHERE customfield_visible(d,i.project_id,i.type_id)
                  ),'commentId',preview.comment_id,
                  'count',CASE WHEN times>1 THEN times END
                )) ORDER BY event_at,event_position,event_id,ordinality) AS items,
                greatest(max(total)-5,0) AS more
         FROM preview
       ) changes
       WHERE changes.items IS NOT NULL`,
      [actor.id, groups.items.filter(({issueId})=>issueId).map(({id}) => id)],
    );
    const details = new Map(rows.map(({moreChanges, ...row}) =>
      [row.id, {...row, ...(moreChanges && {moreChanges})}],
    ));
    const sprintRows = await this.listSprints(client,actor, groups.items.filter(({sprintId}) => sprintId).map(({id}) => id));
    for (const row of sprintRows) details.set(row.id, row);
    const releaseRows = await this.listReleases(client,actor, groups.items.filter(({releaseVersionId}) => releaseVersionId).map(({id}) => id));
    for (const row of releaseRows) details.set(row.id, row);
    const webhookRows = await this.listWebhooks(client,actor, groups.items.filter(({webhookId}) => webhookId).map(({id}) => id));
    for (const {id,webhook} of webhookRows) details.set(id, {id,webhook,issue:null,actor:null,changes:[]});
    const requests = await this.listAccessRequests(client,actor,groups.items.filter(row=>row.accessRequestId).map(row=>row.id));
    const exports = await exportNotices(this.access,client,actor,groups.items);
    return {
      nextCursor: groups.nextCursor,
      items: groups.items.map(({id, lastEventAt, read, systemNotice}) => ({
        ...(systemNotice && !systemNotice.startsWith('access-requests.') && !isExportNotice(systemNotice)
          && !(hideGrace && systemNotice==='sso.domain.grace') && {systemNotice}),
        ...(requests.has(id) && {accessRequest:requests.get(id)}),
        ...(exports.has(id) && {exportJob: exports.get(id)}),
        issue: null, actor: null, changes: [], ...details.get(id),
        id, createdAt: lastEventAt.toISOString(), read,
      })),
    };
  }

  private async listAccessRequests(client:PoolClient,actor: Actor, notificationIds: string[]) {
    const visible = new Map<string, AccessRequestNotice>();
    if (!notificationIds.length) return visible;
    const {rows} = await client.query<{
      id:string; kind:AccessRequestNotice['kind']; projectId:string|null; issueId:string|null; issueKey:string|null;
    }>(`SELECT n.id,split_part(n.system_notice,'.',2) AS kind,r.project_id AS "projectId",r.issue_id AS "issueId",
      p.key||'-'||i.number AS "issueKey"
      FROM notifications n JOIN access_requests r ON r.id=n.access_request_id
      LEFT JOIN projects p ON p.id=r.project_id LEFT JOIN issues i ON i.id=r.issue_id
      WHERE n.id=ANY($1::uuid[]) AND n.user_id=$2`,[notificationIds,actor.id]);
    for (const {id,kind,projectId,issueId,issueKey} of rows) {
      if (!projectId) {
        if (kind === 'approved' || await this.access.can(actor,'permission-directory.users.admin',{},client,'read'))
          visible.set(id,{kind});
        continue;
      }
      if (kind === 'review' && !(await this.access.can(actor,'project.members.manage',{projectId},client,'read'))) continue;
      const mayRead = issueId ? await this.access.can(actor,'issue.view',{projectId,issueId},client,'read')
        : kind === 'review' || await this.access.can(actor,'project.view',{projectId},client,'read');
      if (mayRead) visible.set(id,{kind,projectId,...(issueKey ? {issueKey} : {})});
    }
    return visible;
  }

  private async listSprints(client:PoolClient,actor: Actor, notificationIds: string[]) {
    if (!notificationIds.length) return [];
    const {rows} = await client.query<VisibleDetails & {projectId: string; boardId: string}>(
      `SELECT n.id,NULL::jsonb AS issue,
        jsonb_build_object('id',s.id,'name',s.name,'boardId',b.id,'projectId',b.project_id) AS sprint,
        b.project_id AS "projectId",b.id AS "boardId",h.changes,
        jsonb_build_object('id',n.actor_id,'name',coalesce(u.name,'')) AS actor
      FROM notifications n JOIN board_sprints s ON s.id=n.sprint_id
      JOIN boards b ON b.id=s.board_id JOIN notification_changes h ON h.notification_id=n.id
      LEFT JOIN users u ON u.id=n.actor_id
      WHERE n.user_id=$1 AND n.id=ANY($2::uuid[]) AND s.deleted_at IS NULL`, [actor.id, notificationIds],
    );
    const allowed = new Map<string, boolean>();
    const items: VisibleDetails[] = [];
    for (const {projectId, boardId, ...row} of rows) {
      if (!allowed.has(boardId)) allowed.set(boardId, await canReadBoardEvent(this.access, actor, {projectId, boardId}, client));
      if (allowed.get(boardId)) items.push(row);
    }
    return items;
  }

  private async listReleases(client:PoolClient,actor: Actor, notificationIds: string[]) {
    if (!notificationIds.length) return [];
    const scope = this.access.accessibleProjects(actor, 'project.view');
    const user = '$' + (scope.values.length + 1);
    const ids = '$' + (scope.values.length + 2);
    const {rows} = await client.query<VisibleDetails>(
      `SELECT n.id,NULL::jsonb AS issue,h.changes,
        jsonb_build_object('id',v.id,'name',v.name,'projectId',v.project_id) AS release,
        jsonb_build_object('id',n.actor_id,'name',coalesce(u.name,'')) AS actor
      FROM notifications n JOIN release_versions v ON v.id=n.release_version_id
      JOIN (${scope.sql}) visible ON visible.id=v.project_id
      JOIN notification_changes h ON h.notification_id=n.id
      LEFT JOIN users u ON u.id=n.actor_id
      WHERE n.user_id=${user} AND n.id=ANY(${ids}::uuid[])`,
      [...scope.values, actor.id, notificationIds],
    );
    return rows;
  }

  private async listWebhooks(client:PoolClient,actor: Actor, notificationIds: string[]) {
    if (!notificationIds.length) return [];
    const {rows} = await client.query<{
      id: string; webhookId: string | null; projectId: string | null; name: string | null;
      reason: NonNullable<Notification['webhook']>['reason'];
    }>(
      `SELECT n.id,s.id AS "webhookId",s.project_id AS "projectId",s.name,n.webhook_reason AS reason FROM notifications n
       LEFT JOIN webhook_subscriptions s ON s.id=n.webhook_id AND s.deleted_at IS NULL
       WHERE n.user_id=$1 AND n.id=ANY($2::uuid[])`, [actor.id, notificationIds],
    );
    const allowed = new Map<string | null, boolean>();
    for (const projectId of new Set(rows.filter(row => row.webhookId).map(row => row.projectId))) {
      allowed.set(projectId, projectId
        ? await this.access.can(actor,'webhook.project.manage',{projectId},client,'read')
        : await this.access.can(actor,'webhook.manage',{},client));
    }
    return rows.map(({id,webhookId,projectId,name,reason}) => ({
      id,webhook: {reason,...(webhookId && name && allowed.get(projectId) && {id:webhookId,name,projectId})},
    }));
  }

  async unreadCount(actor: Actor) {
    const {user,values,predicate} = notificationIssueAccess(this.access,actor,'g.issue_id');
    const {rows: [row]} = await this.db.pool.query<{count: number}>(
      `WITH ${notificationAudience(user,'AND n.read_at IS NULL')},
      unread_targets AS (
        SELECT n.issue_id FROM notifications n
        WHERE n.user_id=${user} AND n.read_at IS NULL AND NOT ${hasCommentChanges()}
        UNION ALL
        SELECT n.issue_id FROM notifications n
        JOIN LATERAL (SELECT project_id FROM issues WHERE id=n.issue_id OFFSET 0) i ON TRUE
        WHERE n.user_id=${user} AND n.read_at IS NULL AND ${hasCommentChanges()}
          AND EXISTS (SELECT ${groupChanges(user,commentProjectKeys('i.project_id'))}
            AND (${lastReadAt()} IS NULL OR ${deliveredAt()}>${lastReadAt()}))
      ),
      unread_by_issue AS (
        SELECT issue_id,count(*) AS total FROM unread_targets GROUP BY issue_id
      )
      SELECT coalesce(sum(g.total),0)::int AS count FROM unread_by_issue g WHERE ${predicate}`, [...values,actor.id],
    );
    return {count: row?.count ?? 0};
  }

  async preferences(actor: Actor) {
    const {rows: [row]} = await this.db.pool.query<{preferences: Partial<NotificationPreferences> | null; siteMuted: boolean}>(
      `SELECT n.preferences, NOT (admin_site_setting('defaults')->>'notifyOwnChanges')::boolean AS "siteMuted"
       FROM users u LEFT JOIN notification_state n ON n.user_id=u.id WHERE u.id=$1`, [actor.id],
    );
    return {
      muteOwnActions: row?.preferences?.muteOwnActions ?? row?.siteMuted ?? defaultNotificationPreferences.muteOwnActions,
      events: {...defaultNotificationPreferences.events, ...row?.preferences?.events},
    };
  }

  async savePreferences(actor: Actor, preferences: NotificationPreferences) {
    return this.db.transaction(async ({client}) => {
      await client.query(
        `INSERT INTO notification_state(user_id,preferences) VALUES($1,$2)
         ON CONFLICT (user_id) DO UPDATE SET preferences=excluded.preferences`,
        [actor.id, preferences],
      );
      return preferences;
    });
  }

  async read(actor: Actor, notificationId?: string) {
    const userIds = [actor.id];
    await this.db.transaction(async (tx) => {
      await lockNotificationState(tx, userIds);
      const access = notificationIssueAccess(this.access,actor);
      const values = [...access.values,actor.id];
      const scope = ' AND '+access.predicate+(notificationId ? ` AND n.id=$${values.push(notificationId)} AND (
        NOT ${hasCommentChanges()} OR EXISTS (SELECT ${groupChanges(access.user,commentIssueKeys(access.user,'n.issue_id'))})
      )` : '');
      const {rowCount} = await tx.client.query(
        `UPDATE notifications n SET read_at=clock_timestamp(),last_read_at=clock_timestamp()
         WHERE n.user_id=${access.user} AND n.read_at IS NULL` + scope,
        values,
      );
      if (!rowCount && notificationId) {
        const found = await tx.client.query(`SELECT 1 FROM notifications n WHERE n.user_id=${access.user}` + scope, values);
        if (!found.rowCount) throw resourceNotFound();
      }
      if (!rowCount) return;
      await tx.client.query(
        'UPDATE notification_state SET unread_count=unread_count-$2 WHERE user_id=$1',
        [actor.id,rowCount],
      );
      publishNotificationChange(tx, userIds);
    });
  }
}
