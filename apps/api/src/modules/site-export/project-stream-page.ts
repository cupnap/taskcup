import type { RichDocument, SiteProjectStreamRecord } from '@taskcup/shared';

export const projectExportPageSize = 500;

type CandidatePage = {after:number;upper:number} | {numbers:readonly number[]};
type Scope = {sql:string;values:readonly unknown[]};
export type ProjectIssueRow = SiteProjectStreamRecord['data'] & {
  id:string|null;number:number;description:string;descriptionDocument:RichDocument|null;exportable:boolean;
};

export function projectIssuePage(visible:Scope,projectId:string,selection:CandidatePage) {
  const project = '$'+(visible.values.length+1);
  const first = '$'+(visible.values.length+2);
  const last = '$'+(visible.values.length+3);
  // Look up the unique project/number key before filtering out inactive issues.
  // The lookup can then use the full index even when live-row statistics are stale.
  const candidates = 'numbers' in selection ? `
    SELECT match.id,match.number,match.parent_id
    FROM unnest(${first}::int[]) AS wanted(number)
    CROSS JOIN LATERAL (
      SELECT id,number,parent_id,deleted_at,archived_at FROM issues
      WHERE project_id=${project} AND number=wanted.number
      LIMIT 1
    ) match
    WHERE match.deleted_at IS NULL AND match.archived_at IS NULL
    LIMIT ${projectExportPageSize}` : `
    SELECT id,number,parent_id FROM issues WHERE project_id=${project}
      AND number>${first} AND number<=${last} AND deleted_at IS NULL AND archived_at IS NULL
    ORDER BY number,id LIMIT ${projectExportPageSize}`;
  return {
    values:[...visible.values,projectId,...('numbers' in selection ? [selection.numbers] : [selection.after,selection.upper])],
    sql:`
      WITH candidates AS MATERIALIZED (${candidates}), visible AS MATERIALIZED (
        SELECT i.* FROM (${visible.sql}) i WHERE i.id=ANY(ARRAY(
          SELECT id FROM candidates UNION SELECT parent_id FROM candidates WHERE parent_id IS NOT NULL
        ))
      )
      SELECT i.id,c.number,i.title,i.description,i.description_doc AS "descriptionDocument",i.type_id AS "typeId",
        i.status_id AS "statusId",i.priority_id AS "priorityId",parent.number AS "parentNumber",i.labels,i.due_date::text AS "dueDate",
        i.security_level_id AS "securityLevelId",CASE WHEN NOT author.anonymous_author THEN author.id END AS author,
        CASE WHEN NOT assignee.anonymous_author THEN assignee.id END AS assignee,
        i.created_at,i.updated_at,i.resolved_at,i.resolution_id,i.board_sprint_id,i.board_rank_override,i.story_points,
        i.id IS NOT NULL AND (NOT t.subtask OR parent.id IS NOT NULL) AS exportable
      FROM candidates c LEFT JOIN visible i ON i.id=c.id LEFT JOIN issue_types t ON t.id=i.type_id
      LEFT JOIN users author ON author.id=i.author_id LEFT JOIN users assignee ON assignee.id=i.assignee_id
      LEFT JOIN visible parent ON parent.id=i.parent_id
      ORDER BY c.number`,
  };
}
