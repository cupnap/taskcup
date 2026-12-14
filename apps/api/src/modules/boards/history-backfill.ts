import {backfillReady, registerBackfill} from '../../core';

const name = 'boards.sprint_history_project';
export const overviewSubtaskProjectBackfill = 'boards.overview_subtask_project';

registerBackfill({
  name,
  touches: ['board_sprint_history'],
  async fill(client, after, size) {
    const {rows} = await client.query<{id: string}>(
      `SELECT id FROM board_sprint_history
       WHERE id>=coalesce($1::uuid,'00000000-0000-0000-0000-000000000000')
         AND id IS DISTINCT FROM $1 AND project_id IS NULL
       ORDER BY id LIMIT $2 FOR NO KEY UPDATE`,
      [after, size],
    );
    if (rows.length) await client.query(
      `UPDATE board_sprint_history h SET project_id=s.project_id
       FROM board_sprints s WHERE s.id=h.sprint_id AND h.id=ANY($1::uuid[])`,
      [rows.map(({id}) => id)],
    );
    return {lastId: rows.at(-1)?.id ?? null, count: rows.length};
  },
});

registerBackfill({
  name: overviewSubtaskProjectBackfill,
  touches: ['board_sprint_history'],
  async fill(client, after, size) {
    // Take issue locks first, in the same order used by issue mutations.
    // An interval can close while the batch is waiting for its issue lock.
    const {rows: [result]} = await client.query<{last: string | null; count: number}>(
      `WITH batch AS MATERIALIZED (
         SELECT h.id,h.issue_id FROM board_sprint_history h
         WHERE h.issue_id>=coalesce($1::uuid,'00000000-0000-0000-0000-000000000000') AND h.issue_id IS DISTINCT FROM $1
           AND h.left_at IS NULL AND h.overview_project_id IS NULL
         ORDER BY h.issue_id LIMIT $2
       ), current_issues AS MATERIALIZED (
         SELECT i.id,i.project_id,t.subtask
         FROM batch b JOIN issues i ON i.id=b.issue_id JOIN issue_types t ON t.id=i.type_id
         ORDER BY i.id FOR SHARE OF i
       ), filled AS (
         UPDATE board_sprint_history h SET overview_project_id=i.project_id
         FROM batch b JOIN current_issues i ON i.id=b.issue_id
         WHERE h.id=b.id AND h.left_at IS NULL AND h.overview_project_id IS NULL AND i.subtask
         RETURNING h.id
       )
       SELECT (SELECT issue_id FROM batch ORDER BY issue_id DESC LIMIT 1) AS last,count(*)::int AS count FROM batch`,
      [after, size],
    );
    return {lastId: result!.last, count: result!.count};
  },
});

export function sprintHistoryProject(alias: string, sprint?: string) {
  const project = alias + '.project_id';
  if (backfillReady(name)) return project;
  const original = sprint ? sprint + '.project_id'
    : '(SELECT legacy_sprint.project_id FROM board_sprints legacy_sprint WHERE legacy_sprint.id=' + alias + '.sprint_id)';
  return `coalesce(${project},${original})`;
}
