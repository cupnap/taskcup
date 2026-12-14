import {notificationRuleKey, type NotificationChange, type NotificationKind, type NotificationRules} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {projectRoleHoldersSql} from '../../core';

import {configuredIssueNotificationKind} from './issue-stakeholders';

export function notificationRuleRecipients(rules: NotificationRules, change: NotificationChange) {
  return rules[notificationRuleKey(change)] ?? rules[configuredIssueNotificationKind(rules, change.kind)] ?? [];
}

type Stakeholders = {
  issueId?: string;
  actorId?: string;
  projectLeadId?: string;
  authorId?: string;
  assigneeId?: string | null;
  watchers?: string[];
  boardMembers?: string[];
  releaseApprovers?: string[];
  rules: NotificationRules;
};
type DirectoryRecipient = {token: string; id: string};
export type NotificationDirectory = Map<string, DirectoryRecipient[]>;

export async function notificationRecipients(
  client: Pick<PoolClient, 'query'>, projectId: string, source: Stakeholders,
  changes: NotificationChange[], mentionIds: string[], resolved?: NotificationDirectory,
  trace?: (userId: string, recipient: string, kind: NotificationKind) => void,
) {
  const byUser = new Map<string, Set<NotificationKind>>();
  const directory = new Map<string, Set<NotificationKind>>();
  function add(target: Map<string, Set<NotificationKind>>, id: string, kind: NotificationKind) {
    const kinds = target.get(id);
    if (kinds) kinds.add(kind);
    else target.set(id, new Set([kind]));
  }
  function match(id: string, recipient: string, kind: NotificationKind) {
    add(byUser, id, kind);
    trace?.(id, recipient, kind);
  }

  const people: Record<string, string[]> = {
    watchers: source.watchers ?? [],
    author: source.authorId ? [source.authorId] : [],
    assignee: source.assigneeId ? [source.assigneeId] : [],
    mentioned: mentionIds,
    boardMembers: source.boardMembers ?? [],
    releaseApprovers: source.releaseApprovers ?? [],
    projectLead: source.projectLeadId ? [source.projectLeadId] : [],
    currentUser: source.actorId ? [source.actorId] : [],
  };
  for (const change of changes) {
    const {kind} = change;
    for (const recipient of notificationRuleRecipients(source.rules,change)) {
      const ids = people[recipient];
      if (ids) for (const id of ids) match(id, recipient, kind);
      else if (recipient.startsWith('user:')) match(recipient.slice(5), recipient, kind);
      else add(directory, recipient, kind);
    }
  }
  if (!directory.size) return byUser;

  const tokens = [...directory.keys()].sort();
  // Component leads and user/group fields depend on the issue; roles and groups only on the project.
  const issueId = tokens.some(token => issueTokenKinds.has(token.split(':')[0]!)) ? source.issueId ?? null : null;
  const key = JSON.stringify([projectId, issueId, tokens]);
  let rows = resolved?.get(key);
  if (!rows) {
    rows = await directoryRecipients(client, projectId, tokens, issueId);
    resolved?.set(key, rows);
  }
  for (const {token, id} of rows) for (const kind of directory.get(token)!) match(id, token, kind);
  return byUser;
}

const issueTokenKinds = new Set(['componentLead', 'userField', 'groupField']);

// Expand recipients from the same roster, role assignments and groups as permissions.
async function directoryRecipients(client: Pick<PoolClient, 'query'>, projectId: string, tokens: string[], issueId: string | null) {
  const {rows} = await client.query<DirectoryRecipient>(
    `WITH targets AS (
       SELECT token,split_part(token,':',1) AS kind,split_part(token,':',2) AS recipient
       FROM unnest($2::text[]) token
     ), field_targets AS (
       SELECT t.token,d.kind,v.value FROM targets t
       JOIN customfield_definitions d ON d.id=CASE WHEN t.kind IN ('userField','groupField') THEN t.recipient::uuid END
       JOIN customfield_values v ON v.issue_id=$3 AND v.field_id=d.id
       JOIN issues i ON i.id=v.issue_id AND i.project_id=$1
       WHERE ((t.kind='userField' AND d.kind IN ('user','users')) OR (t.kind='groupField' AND d.kind IN ('group','groups')))
         AND customfield_visible(d,i.project_id,i.type_id)
     ), field_people AS (
       SELECT f.token, f.kind, entry.id::uuid AS id FROM field_targets f
       CROSS JOIN LATERAL jsonb_array_elements_text(
         CASE jsonb_typeof(f.value) WHEN 'array' THEN f.value WHEN 'string' THEN jsonb_build_array(f.value) ELSE '[]'::jsonb END
       ) entry(id)
     )
     SELECT t.token,g.user_id AS id FROM targets t JOIN permission_effective_group_members g
       ON g.group_id=CASE WHEN t.kind='group' THEN t.recipient::uuid END
     UNION ALL
     SELECT t.token,r.user_id FROM targets t
       CROSS JOIN LATERAL (${projectRoleHoldersSql('$1', 't.recipient')}) r
     WHERE t.kind='role'
     UNION ALL
     SELECT t.token,c.lead_id FROM targets t CROSS JOIN issue_components link
       JOIN project_components c ON c.id=link.component_id AND c.project_id=$1
     WHERE t.kind='componentLead' AND link.issue_id=$3 AND c.lead_id IS NOT NULL
     UNION ALL
     SELECT f.token,f.id FROM field_people f WHERE f.kind IN ('user','users')
     UNION ALL
     SELECT f.token,g.user_id FROM field_people f JOIN permission_effective_group_members g ON g.group_id=f.id
     WHERE f.kind IN ('group','groups')`,
    [projectId, tokens, issueId],
  );
  return rows;
}
