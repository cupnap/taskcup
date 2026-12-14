import {constantText} from '../../core/issue-constant-text';

export const effectiveSprint = 'CASE WHEN t.subtask THEN parent.board_sprint_id ELSE i.board_sprint_id END';
export const deletedSprints = 'ARRAY(SELECT id FROM board_sprints WHERE deleted_at IS NOT NULL)';
export const unscheduled = `(i.board_sprint_id IS NULL OR i.board_sprint_id=ANY(${deletedSprints}))`;
export const epicId = 'CASE WHEN parent.epic THEN parent.id WHEN grandparent.epic THEN grandparent.id END';
export const cardFields = (language?: string) => `i.id,p.key || '-' || i.number AS key,i.title,i.status_id AS "statusId",
  t.id AS "typeId",${constantText('t', language, 'name', 'tc')} AS "typeName",
  priority.id AS "priorityId",${constantText('priority', language)} AS "priorityName",p.id AS "projectId",p.name AS "projectName",st.category AS "statusCategory",
  m.column_id AS "columnId",sp.id AS "sprintId",i.story_points AS "storyPoints",
  CASE WHEN t.subtask THEN parent.id END AS "parentId",
  CASE WHEN t.subtask THEN p.key || '-' || parent.number END AS "parentKey",
  i.board_rank AS rank,i.labels,i.assignee_id AS "assigneeId",u.name AS "assigneeName",
  ${epicId} AS "epicId",
  CASE WHEN parent.epic THEN coalesce(parent.epic_name,parent.title)
       WHEN grandparent.epic THEN coalesce(grandparent.epic_name,grandparent.title) END AS "epicName",
  CASE WHEN parent.epic THEN parent.epic_color WHEN grandparent.epic THEN grandparent.epic_color END AS "epicColor",
  i.flagged,
  i.updated_at AS "updatedAt"`;

// Keep each ancestor lookup correlated so even stale statistics cannot turn it
// into a join between two scans of the project's issues.
function ancestor(id: string, alias: string, needed: string) {
  return `LEFT JOIN LATERAL (
    SELECT v.id,v.project_id,v.parent_id,v.number,v.title,v.epic_name,v.epic_color,v.board_sprint_id,k.epic
    FROM (SELECT * FROM readable WHERE id=${id} AND (${needed}) LIMIT 1) v
    JOIN issue_types k ON k.id=v.type_id
  ) ${alias} ON ${alias}.project_id=i.project_id`;
}

const joinParent = ancestor('i.parent_id', 'parent', 'i.parent_id IS NOT NULL');
const joinGrandparent = ancestor('parent.parent_id', 'grandparent', 'NOT parent.epic AND parent.parent_id IS NOT NULL');
export const epicJoins = joinParent + '\n' + joinGrandparent;
