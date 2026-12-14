import type {Transaction} from '../../core';
import {recordIssueChangesFrom} from '../issues';

import type {IssueConnection} from '../issues';

const affected = `
  SELECT v.issue_id,v.field_id,d.kind,d.name,v.value AS before,
    customfield_rebase_version(v.value,$1,$2) AS after
  FROM customfield_values v JOIN customfield_definitions d ON d.id=v.field_id
  WHERE v.issue_id=ANY($4::uuid[]) AND (
    d.kind='version' AND v.text_value=$1::uuid::text OR
    d.kind='versions' AND v.list_value @> ARRAY[$1::uuid::text]
  )`;

function snapshot(column: 'before' | 'after') {
  const value = 'a.' + column;
  const name = `(SELECT name FROM release_versions WHERE id=(${value} #>> '{}')::uuid AND project_id=$3)`;
  const names = `(SELECT jsonb_agg(r.name ORDER BY member.ord)
    FROM jsonb_array_elements_text(${value}) WITH ORDINALITY AS member(id,ord)
    JOIN release_versions r ON r.id=member.id::uuid AND r.project_id=$3)`;
  return `to_jsonb(jsonb_build_array(jsonb_build_object(
     'id',a.field_id,'kind',a.kind,'name',a.name,'value',${value},
     'displayValue',CASE WHEN a.kind='versions' THEN ${names} ELSE to_jsonb(${name}) END
   ))::text)`;
}

export async function moveCustomVersionBatch(
  tx: Transaction, actorId: string, projectId: string, sourceId: string, targetId: string | null,
  cursor: string | null, size: number,
) {
  const {client} = tx;
  const {rows} = await client.query<{id: string}>(
    `SELECT id FROM issues WHERE project_id=$1 ${cursor ? 'AND id>$3' : ''} ORDER BY id LIMIT $2`,
    cursor ? [projectId, size, cursor] : [projectId, size],
  );
  const ids = rows.map(({id}) => id);
  if (!ids.length) return ids;
  await client.query(
    `SELECT i.id FROM issues i WHERE i.id=ANY($4::uuid[])
       AND EXISTS (SELECT 1 FROM (${affected}) a WHERE a.issue_id=i.id)
       AND i.project_id=$3 ORDER BY i.id FOR NO KEY UPDATE`, [sourceId, targetId, projectId, ids],
  );
  await recordIssueChangesFrom(tx, actorId, {
    cte: `affected AS MATERIALIZED (${affected}), cleared AS (
       DELETE FROM customfield_values v USING affected a
       WHERE v.issue_id=a.issue_id AND v.field_id=a.field_id AND a.after IS NULL
       RETURNING v.issue_id,v.field_id
     ), replaced AS (
       UPDATE customfield_values v SET value=a.after,
         text_value=CASE WHEN a.kind='version' THEN a.after #>> '{}' END,
         list_value=CASE WHEN a.kind='versions' THEN ARRAY(SELECT jsonb_array_elements_text(a.after)) END
       FROM affected a WHERE v.issue_id=a.issue_id AND v.field_id=a.field_id AND a.after IS NOT NULL
       RETURNING v.issue_id,v.field_id
     ), changed AS (
       SELECT * FROM cleared UNION ALL SELECT * FROM replaced
     ), touched AS (
       UPDATE issues i SET updated_at=statement_timestamp() FROM (SELECT DISTINCT issue_id FROM changed) a WHERE i.id=a.issue_id
     )`,
    sql: `SELECT a.issue_id,'customFields.' || a.field_id AS field,${snapshot('before')} AS before,
       ${snapshot('after')} AS after FROM affected a JOIN changed USING(issue_id,field_id)`,
    values: [sourceId, targetId, projectId, ids],
  });
  return ids;
}

export async function retireCustomVersionDefaults(
  client: IssueConnection, projectId: string, sourceId: string, targetId: string | null,
) {
  const references = (alias: string) =>
    `(${alias}.default_value=to_jsonb($1::uuid) OR ${alias}.default_value ? $1::uuid::text)`;
  const {rows} = await client.query<{id: string}>(
    `SELECT d.id FROM customfield_definitions d
     WHERE d.owner_project_id=$2 AND d.kind IN ('version','versions')
       AND (${references('d')} OR EXISTS (
         SELECT 1 FROM customfield_contexts c WHERE c.field_id=d.id AND ${references('c')}
       ))
     ORDER BY d.id FOR UPDATE OF d`, [sourceId, projectId],
  );
  const fields = rows.map(({id}) => id);
  if (!fields.length) return;
  const values = [sourceId, targetId, fields];
  await client.query(
    `UPDATE customfield_definitions d
     SET default_value=customfield_rebase_version(d.default_value,$1,$2)
     WHERE d.id=ANY($3::uuid[]) AND ${references('d')}`, values,
  );
  await client.query(
    `UPDATE customfield_contexts c
     SET default_value=customfield_rebase_version(c.default_value,$1,$2)
     WHERE c.field_id=ANY($3::uuid[]) AND ${references('c')}`, values,
  );
}
