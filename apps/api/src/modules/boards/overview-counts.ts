import type { IssueConnection } from '../issues';

export const parentInProject = `SELECT v.* FROM (
    SELECT project_id,board_sprint_id FROM readable WHERE id=i.parent_id LIMIT 1
  ) v WHERE v.project_id=i.project_id`;

export function openSprintIssues(sprint: string) {
  return `i.id=ANY(ARRAY(SELECT issue_id FROM board_sprint_history
    WHERE sprint_id=${sprint} AND left_at IS NULL))`;
}

export type CountRow = {columnId: string | null; sprintId: string | null; active: boolean; count: number; points: number; estimate: number; wipCount: number; backlog: boolean};
export type SubtaskOverview = {history:string; children?:string; parent:string};
type CountSource = {withRows:string; boardId:string; values:unknown[]; filter:string};

export async function smallOverviewProject(client: IssueConnection, projectId: string) {
  const maxIssues = 256;
  const {rows} = await client.query<{id:string}>(`SELECT id FROM issues WHERE project_id=$1
    ORDER BY number LIMIT $2`, [projectId,maxIssues+1]);
  return rows.length <= maxIssues ? rows.map(({id}) => id) : undefined;
}

export function columnCounts(source: CountSource, counts: string, client: IssueConnection) {
  const {withRows, boardId, values} = source;
  // Reduce the wide board to per-status totals before joining its columns.
  // Materializing only the aggregate inputs keeps GROUP BY ordering from
  // driving a whole-project status index scan and spilling an incremental
  // sort when visibility selectivity is underestimated.
  return client.query<CountRow>(
    `${withRows}, candidates AS NOT MATERIALIZED (${counts}),
    categorized AS NOT MATERIALIZED (
      SELECT i.id,i.project_id,i.parent_id,i.status_id,i.story_points,i.estimate,i.matches_filters,
        i.type_id=ANY(ARRAY(SELECT id FROM issue_types WHERE subtask)) AS subtask
      FROM candidates i WHERE i.type_id<>ALL(ARRAY(SELECT id FROM issue_types WHERE epic))
    ), eligible AS MATERIALIZED (
      SELECT i.status_id,i.subtask,i.story_points,i.estimate,i.matches_filters
      FROM categorized i WHERE CASE WHEN i.subtask THEN EXISTS (${parentInProject} OFFSET 0) ELSE true END
    ), counted AS (
      SELECT i.status_id,i.subtask,
        count(*) FILTER (WHERE i.matches_filters)::integer AS count,
        coalesce(sum(i.story_points::numeric) FILTER (WHERE i.matches_filters),0) AS points,
        coalesce(sum(i.estimate::numeric) FILTER (WHERE i.matches_filters),0) AS estimate,
        count(*)::integer AS "wipCount"
      FROM eligible i GROUP BY i.status_id,i.subtask
    )
    SELECT m.column_id AS "columnId",NULL::uuid AS "sprintId",g.count,g."wipCount",
      false AS active,NOT g.subtask AND c.backlog AS backlog,
      least(g.points,${Number.MAX_VALUE}::numeric)::double precision AS points,
      greatest(-${Number.MAX_VALUE}::numeric,least(${Number.MAX_VALUE}::numeric,g.estimate))::double precision AS estimate
    FROM counted g
    JOIN board_column_statuses m ON m.board_id=${boardId} AND m.status_id=g.status_id
    JOIN board_columns c ON c.id=m.column_id`, values,
  );
}

export function scrumCounts(source: CountSource, counts:string, client:IssueConnection, subtasks:SubtaskOverview, summary?:string) {
  const {withRows, boardId, values} = source;
  const normalTypes = 'i.type_id<>ALL(ARRAY(SELECT id FROM issue_types WHERE epic OR subtask))';
  const summarized = summary ? `, summary AS MATERIALIZED (
    SELECT i.*,(${source.filter}) AS matches_filters FROM (${summary}) i WHERE ${normalTypes}
  ), matching_counts AS (
    SELECT status_id,board_sprint_id,sum(issue_count)::integer AS count,sum(points) AS points
    FROM summary WHERE matches_filters GROUP BY status_id,board_sprint_id
  ), wip_counts AS (
    SELECT status_id,board_sprint_id,sum(issue_count)::integer AS "wipCount"
    FROM summary GROUP BY status_id,board_sprint_id HAVING sum(issue_count)>0
  )` : '';
  const topLevel = summary
    ? `SELECT w.status_id,w.board_sprint_id AS sprint_id,false AS subtask,
        coalesce(m.count,0) AS count,coalesce(m.points,0) AS points,0::numeric AS estimate,w."wipCount"
      FROM wip_counts w LEFT JOIN matching_counts m ON m.status_id=w.status_id
        AND m.board_sprint_id IS NOT DISTINCT FROM w.board_sprint_id`
    : `SELECT i.status_id,i.board_sprint_id AS sprint_id,false AS subtask,
        count(*) FILTER (WHERE i.matches_filters)::integer AS count,
        coalesce(sum(i.story_points::numeric) FILTER (WHERE i.matches_filters),0) AS points,
        coalesce(sum(i.estimate::numeric) FILTER (WHERE i.matches_filters),0) AS estimate,
        count(*)::integer AS "wipCount"
      FROM candidates i WHERE ${normalTypes}
      GROUP BY i.status_id,i.board_sprint_id`;
  // When the filtered fallback reads the issues anyway, reuse its narrow rows
  // for the active children. A separate TQL match would repeat the same work.
  const children = subtasks.children ? '(' + subtasks.children + ')' : 'candidates';
  return client.query<CountRow>(
    `${withRows}, candidates AS ${subtasks.children ? 'NOT MATERIALIZED' : 'MATERIALIZED'} (${counts})${summarized},
    active_subtask_ids AS MATERIALIZED (SELECT DISTINCT issue_id FROM (${subtasks.history}) active),
    subtask_children AS MATERIALIZED (SELECT * FROM ${children} i
      WHERE i.parent_id IS NOT NULL AND i.type_id=ANY(ARRAY(SELECT id FROM issue_types WHERE subtask))
        ${subtasks.children ? '' : 'AND i.id=ANY(ARRAY(SELECT issue_id FROM active_subtask_ids))'}),
    subtask_parents AS MATERIALIZED (SELECT id,project_id,board_sprint_id FROM (${subtasks.parent}) parent),
    counted AS (
      ${topLevel}
      UNION ALL
      SELECT i.status_id,parent.board_sprint_id,true,
        count(*) FILTER (WHERE i.matches_filters)::integer,
        coalesce(sum(i.story_points::numeric) FILTER (WHERE i.matches_filters),0),
        coalesce(sum(i.estimate::numeric) FILTER (WHERE i.matches_filters),0),
        count(*)::integer
      FROM subtask_children i JOIN subtask_parents parent ON parent.id=i.parent_id AND parent.project_id=i.project_id
      GROUP BY i.status_id,parent.board_sprint_id
    )
    SELECT m.column_id AS "columnId",sp.id AS "sprintId",g.count,g."wipCount",
      coalesce(sp.status='active',false) AS active,
      least(g.points,${Number.MAX_VALUE}::numeric)::double precision AS points,
      greatest(-${Number.MAX_VALUE}::numeric,least(${Number.MAX_VALUE}::numeric,g.estimate))::double precision AS estimate,
      NOT g.subtask AND coalesce(
        (sp.id IS NULL AND st.category<>'done') OR sp.status IN ('planned','active'), false
      ) AS backlog
    FROM counted g JOIN issue_statuses st ON st.id=g.status_id
    LEFT JOIN board_column_statuses m ON m.board_id=${boardId} AND m.status_id=g.status_id
    ${summary ? `LEFT JOIN LATERAL (
      SELECT s.id,s.status FROM board_sprints s WHERE s.id=g.sprint_id AND s.deleted_at IS NULL OFFSET 0
    ) sp ON true` : 'LEFT JOIN board_sprints sp ON sp.id=g.sprint_id AND sp.deleted_at IS NULL'}`, values,
  );
}
