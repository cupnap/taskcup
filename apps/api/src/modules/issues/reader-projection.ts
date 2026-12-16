import {constantText} from '../../core/issue-constant-text';
import type {IssueListItem} from '@taskcup/shared';
import {attachmentCountSql} from './attachment-count';
import {issueVersionSql} from './version';

export type IssueDates = {createdAt: Date; updatedAt: Date; resolvedAt: Date | null};
export type IssueListRow = Omit<IssueListItem, keyof IssueDates> & IssueDates;

export function formatDates<T extends IssueDates>({createdAt, updatedAt, resolvedAt, ...row}: T) {
  return {
    ...row,
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
    resolvedAt: resolvedAt?.toISOString() ?? null,
  };
}

export const issueKey = "p.key || '-' || i.number";
export const details = (language?: string, parent = 'i.parent_id') => `
  i.id, ${issueKey} AS key, i.number, i.project_id AS "projectId", i.title,
  i.type_id AS "typeId", i.status_id AS "statusId", i.priority_id AS "priorityId",
  i.author_id AS "authorId", i.assignee_id AS "assigneeId", ${parent} AS "parentId",
  i.labels, i.due_date::text AS "dueDate", i.created_at AS "createdAt",
  i.updated_at AS "updatedAt", i.resolved_at AS "resolvedAt",
  jsonb_build_object('id',t.id,'name',${constantText('t', language, 'name', 'tc')},'position',t.position,
    'epic',t.epic,'subtask',t.subtask,'isDefault',t.is_default,
    'hierarchyLevel',t.hierarchy_level,
    'catalogueId',t.catalogue_id,'icon',t.icon,'description',${constantText('t', language, 'description', 'tc')}) AS "type",
  jsonb_build_object('id',s.id,'name',${constantText('s', language)},'position',s.position,
    'category',s.category,'color',s.color,'isDefault',s.is_default) AS status,
  jsonb_build_object('id',r.id,'name',${constantText('r', language)},'position',r.position,'isDefault',r.id=priority_scheme.default_id,
    'icon',r.icon,'color',r.color,'description',${constantText('r', language, 'description')}) AS priority,
  jsonb_build_object('id',a.id,'name',coalesce(i.external_author,a.name)) AS author,
  CASE WHEN u.id IS NOT NULL THEN jsonb_strip_nulls(
    jsonb_build_object('id',u.id,'name',u.name,'active',nullif(u.active,true))
  ) END AS assignee`;
export const documentColumns = (language?: string) => `${attachmentCountSql} AS "selectedAttachments",${issueVersionSql('i.updated_at')} AS version,p.archived,i.archived_at AS "archivedAt",i.description,
  i.description_doc AS "descriptionDoc",i.unchecked_mentions AS "uncheckedMentions",
  i.description_plain AS "descriptionPlain",i.description_version AS "descriptionVersion",
  CASE WHEN res.id IS NOT NULL THEN jsonb_build_object('id',res.id,'name',${constantText('res', language)},
    'legacyKey',res.legacy_key,'isDefault',res.is_default) END AS resolution`;
const joinIssueDetails = `
  JOIN issue_types t ON t.id=i.type_id
  JOIN issue_type_catalogue tc ON tc.id=t.catalogue_id
  JOIN issue_statuses s ON s.id=i.status_id
  JOIN issue_priorities r ON r.id=i.priority_id
  JOIN issue_config_projects config ON config.project_id=i.project_id
  JOIN issue_config_schemes priority_scheme ON priority_scheme.id=config.priority_scheme_id
  JOIN users a ON a.id=i.author_id
  LEFT JOIN users u ON u.id=i.assignee_id`;
export const joinDetails = 'JOIN projects p ON p.id=i.project_id' + joinIssueDetails;
export const joinPointDetails = `JOIN LATERAL (
  SELECT key,archived FROM projects WHERE id=i.project_id LIMIT 1
) p ON true` + joinIssueDetails;
