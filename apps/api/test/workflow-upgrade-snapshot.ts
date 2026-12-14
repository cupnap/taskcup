import assert from 'node:assert/strict';
import type {Pool} from 'pg';

const withoutLabels = (column: 'live' | 'draft') => `jsonb_set(${column},'{statuses}',(
  SELECT coalesce(jsonb_agg(status - 'translations' ORDER BY position),'[]')
  FROM jsonb_array_elements(${column}->'statuses') WITH ORDINALITY AS statuses(status,position)
)) AS ${column}`;

export async function legacyWorkflowRows(pool: Pool) {
  const {rows} = await pool.query(`
    SELECT project_id,version,${withoutLabels('live')},${withoutLabels('draft')}
    FROM workflow_schemes ORDER BY project_id`);
  return rows;
}

export async function assertSeededWorkflowLabels(pool: Pool) {
  const {rows} = await pool.query<{labels: Record<string, string>}>(`
    SELECT jsonb_object_agg(status->>'category', status #>>'{translations,de,name}') AS labels
    FROM workflow_schemes w CROSS JOIN LATERAL (VALUES (w.live), (w.draft)) AS states(definition)
    CROSS JOIN LATERAL jsonb_array_elements(definition->'statuses') status
    GROUP BY w.project_id,definition`);
  assert.equal(rows.length, 3);
  for (const {labels} of rows) assert.deepEqual(labels,
    {todo: 'Zu erledigen', in_progress: 'In Bearbeitung', done: 'Erledigt'});
}
