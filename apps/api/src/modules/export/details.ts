import {documentToText, mentionKey, type Actor, type IssueComment} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService, visibleIssues} from '../../core';
import {issueMentionNames, storedDocument, storedText} from '../issues';
import type {ExportAttachment, ExportComment, ExportRow} from './formats';

type DocumentRow = {
  issueId: string; projectId: string;
  body: string; document: unknown; plain: boolean;
};


export async function descriptions(client: PoolClient, access: AccessService, actor: Actor, ids: string[]) {
  const {rows} = await client.query<DocumentRow>(
    `SELECT id AS "issueId",project_id AS "projectId",description AS body,description_doc AS document,
      description_plain AS plain FROM issues WHERE id=ANY($1::uuid[])`, [ids],
  );
  const texts = rows.map(row => ({...row, document: storedDocument(storedText(row.body, row.document, false, row.plain))}));
  const names = await issueMentionNames(client, access, actor, texts);
  return new Map(texts.map(row => {
    const allowed = names(row);
    const mentionName = (id: string) => allowed.get(id)?.name;
    return [row.issueId, {description: row.document, mentionName, text: documentToText(row.document, {mentionName})}];
  }));
}

export function commentDetails(comments: IssueComment[]) {
  const result = new Map<string, ExportComment[]>();
  for (const row of comments) {
    const allowed = new Map(row.mentions?.map(person => [mentionKey(person), person.name]));
    const body = row.bodyDocument ? documentToText(row.bodyDocument, {mentionName: id => allowed.get(id)}) : row.body;
    const entries = result.get(row.issueId) ?? [];
    entries.push({id: row.id, createdAt: row.createdAt, author: row.author.name, body});
    result.set(row.issueId, entries);
  }
  return result;
}

export async function exportDetails(client: PoolClient, access: AccessService, actor: Actor, ids: string[], comments: Map<string, ExportComment[]>) {
  const description = await descriptions(client, access, actor, ids);
  const scope = visibleIssues(access, actor, true);
  const idsParam = '$' + (scope.values.length + 1);
  const {rows} = await client.query<{
    id: string; project_id: string; parent: string | null; parent_id: string | null;
    attachments: ExportAttachment[]; links: string[]; linked_ids: string[];
  }>(
    `WITH candidates AS MATERIALIZED (SELECT id, project_id, parent_id FROM issues WHERE id=ANY(${idsParam}::uuid[])),
           attachments AS MATERIALIZED (
             SELECT a.issue_id,jsonb_agg(jsonb_build_object(
               'id',a.id,'name',a.name,'size',a.size,'author',person.name,
               'createdAt',to_char(a.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
             ) ORDER BY a.created_at,a.id) AS files
             FROM candidates c JOIN issue_attachments a ON a.issue_id=c.id
             JOIN users person ON person.id=a.author_id
             WHERE c.project_id NOT IN (SELECT policy_blocked_projects('attachments')) GROUP BY a.issue_id
           ),
           edges AS MATERIALIZED (
             SELECT c.id,l.target_id AS related,t.outward AS label
             FROM candidates c JOIN issue_links l ON l.source_id=c.id JOIN issue_link_types t ON t.outward_key=l.kind
             UNION ALL
             SELECT c.id,l.source_id AS related,t.inward AS label
             FROM candidates c JOIN issue_links l ON l.target_id=c.id JOIN issue_link_types t ON t.outward_key=l.kind
           ),
           related_ids AS MATERIALIZED (
             SELECT parent_id AS id FROM candidates WHERE parent_id IS NOT NULL
             UNION SELECT related FROM edges
           ),
           related_keys AS MATERIALIZED (
             SELECT v.id,p.key || '-' || v.number AS key FROM related_ids r
             JOIN LATERAL (SELECT id,project_id,number FROM (${scope.sql}) v
               WHERE v.id=r.id AND v.deleted_at IS NULL LIMIT 1) v ON true
             JOIN projects p ON p.id=v.project_id
             WHERE v.project_id NOT IN (SELECT policy_blocked_projects('export'))
           ),
           links AS MATERIALIZED (
             SELECT e.id,array_agg(e.label || ' ' || r.key ORDER BY e.label,r.key) AS labels,
               array_agg(DISTINCT r.id) AS linked_ids
             FROM edges e JOIN related_keys r ON r.id=e.related GROUP BY e.id
           )
     SELECT c.id,c.project_id,p.key AS parent,p.id AS parent_id,coalesce(a.files,'[]'::jsonb) AS attachments,
       coalesce(l.labels,'{}') AS links,coalesce(l.linked_ids,'{}') AS linked_ids
     FROM candidates c LEFT JOIN attachments a ON a.issue_id=c.id
     LEFT JOIN related_keys p ON p.id=c.parent_id LEFT JOIN links l ON l.id=c.id`,
    [...scope.values, ids],
  );
  return new Map(rows.map(row => {
    const entries = comments.get(row.id) ?? [];
    const document = {...description.get(row.id), comments: entries, attachments: row.attachments};
    return [row.id, {document, access: {
      related: row.parent_id ? [row.parent_id, ...row.linked_ids] : row.linked_ids,
      attachmentProject: row.attachments.length ? row.project_id : undefined,
    }, values: {
      description: document.text ?? '', comments: entries.map(comment => [comment.createdAt, comment.author, comment.body].join(' — ')),
      attachmentNames: row.attachments.map(attachment => attachment.name),
      attachments: row.attachments.length, parent: row.parent, links: row.links,
    } satisfies ExportRow}];
  }));
}
