import type {NotificationKind, NotificationRules} from '@taskcup/shared';
import type {PoolClient} from 'pg';

type Connection = Pick<PoolClient, 'query'>;
type IssueNotificationScope = {issueId: string; projectId: string; actorId?: string};
type Source = {
  authorId: string;
  assigneeId: string | null;
  projectLeadId: string;
  watchers: string[];
  rules: NotificationRules;
  schemeId: string;
  schemeName: string;
  projectArchived: boolean;
};

const issueNotificationFallback: Partial<Record<NotificationKind, NotificationKind>> = {
  resolved: 'statusChanged', closed: 'statusChanged', reopened: 'statusChanged', moved: 'updated',
  deleted: 'updated', commentEdited: 'commented', commentDeleted: 'commented',
  worklogCreated: 'updated', worklogUpdated: 'updated', worklogDeleted: 'updated',
};

export function configuredIssueNotificationKind(rules: NotificationRules, kind: NotificationKind) {
  return rules[kind] === undefined ? issueNotificationFallback[kind] ?? kind : kind;
}

type StakeholderOptions = {includeArchived?: boolean; deleted?: boolean; commentId?: string};
export type StakeholderRequest = IssueNotificationScope & StakeholderOptions;

export async function issueNotificationStakeholders(
  client: Connection, scope: IssueNotificationScope, options: StakeholderOptions = {},
) {
  return (await issueNotificationStakeholdersBatch(client, [{...scope, ...options}])).get(0);
}

// One statement for a batch of events. Issues are locked in ID order so concurrent batches cannot deadlock.
export async function issueNotificationStakeholdersBatch(client: Connection, requests: readonly StakeholderRequest[]) {
  const sources = new Map<number, Source & IssueNotificationScope>();
  if (!requests.length) return sources;
  const {rows} = await client.query<Source & {index: number}>(
    `WITH input AS MATERIALIZED (
       SELECT * FROM jsonb_to_recordset($1::jsonb) r("index" int,"issueId" uuid,"projectId" uuid,
         "includeArchived" boolean,deleted boolean,"commentId" uuid)
     ), item AS MATERIALIZED (
       SELECT r."index",i.* FROM (SELECT * FROM input ORDER BY "issueId","index") r
       CROSS JOIN LATERAL (
         SELECT id,project_id,author_id,assignee_id FROM issues
         WHERE id=r."issueId" AND project_id=r."projectId" AND (deleted_at IS NOT NULL)=r.deleted
           AND (r."includeArchived" OR archived_at IS NULL) LIMIT 1 FOR SHARE
       ) i
       WHERE r."commentId" IS NULL OR EXISTS (SELECT FROM issue_comments c WHERE c.id=r."commentId" AND c.issue_id=i.id)
     )
     SELECT i."index",i.author_id AS "authorId",i.assignee_id AS "assigneeId",p.lead_id AS "projectLeadId",
       CASE WHEN (SELECT (admin_site_setting('features')->>'watching')::boolean)
         THEN ARRAY(SELECT user_id FROM issue_watchers WHERE issue_id=i.id) ELSE '{}'::uuid[] END AS watchers,
       s.rules || p.notification_rules AS rules,s.id AS "schemeId",s.name AS "schemeName",p.archived AS "projectArchived"
     FROM item i JOIN projects p ON p.id=i.project_id
     JOIN notification_schemes s ON s.id=p.notification_scheme_id`,
    [JSON.stringify(requests.map(({issueId, projectId, includeArchived = false, deleted = false, commentId}, index) =>
      ({index, issueId, projectId, includeArchived, deleted, commentId: commentId ?? null})))],
  );
  for (const {index, ...source} of rows) {
    const {issueId, projectId, actorId} = requests[index]!;
    sources.set(index, {...source, issueId, projectId, ...(actorId !== undefined && {actorId})});
  }
  return sources;
}
