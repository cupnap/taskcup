import type {PoolClient} from 'pg';

export async function lockIssueBackfillBatch(client: PoolClient, after: string | null, size: number, missing: string) {
  const {rows} = await client.query<{id: string}>(
    `SELECT id FROM issues
     WHERE id>=coalesce($1::uuid,'00000000-0000-0000-0000-000000000000')
       AND id IS DISTINCT FROM $1 AND (${missing})
     ORDER BY id LIMIT $2 FOR NO KEY UPDATE`, [after, size],
  );
  const ids = rows.map(({id}) => id);
  return {ids, lastId: ids.at(-1) ?? null, count: ids.length};
}
