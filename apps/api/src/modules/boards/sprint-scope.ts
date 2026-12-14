import type { PoolClient } from 'pg';

export const retainedSprintMembership = "(h.left_at IS NULL OR h.exit_outcome IN ('done_at_completion','carried_over'))";

export async function sprintProjectIds(client: PoolClient, sprintId: string, membership: 'current' | 'retained') {
  const members = membership === 'current'
    ? 'FROM issues WHERE board_sprint_id=$1 AND deleted_at IS NULL'
    : `FROM board_sprint_history h WHERE h.sprint_id=$1 AND ${retainedSprintMembership}`;
  // Step over each project's range in the sprint index, including large projects.
  const {rows} = await client.query<{id: string}>(
    `WITH RECURSIVE member_projects(id) AS (
       (SELECT project_id ${members} ORDER BY project_id LIMIT 1)
       UNION ALL
       SELECT next.project_id FROM member_projects p
       CROSS JOIN LATERAL (
         SELECT project_id ${members} AND project_id>p.id ORDER BY project_id LIMIT 1
       ) next
     ) SELECT id FROM member_projects`, [sprintId],
  );
  return rows.map(({id}) => id);
}
