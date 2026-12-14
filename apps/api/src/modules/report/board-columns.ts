import type { PoolClient } from 'pg';

export type Column = 'todo' | 'progress' | 'done';
type Status = {id: string; column: Column};

export const isBoardDone = (columns: ReadonlyMap<string, Column>, status: string) => columns.get(status) === 'done';

export async function readReportColumns(client: PoolClient, boardId: string) {
  const {rows} = await client.query<Status>(`
    WITH lanes AS (
      SELECT id,position,min(position) OVER () AS first,max(position) OVER () AS last
      FROM board_columns WHERE board_id=$1 AND NOT backlog
    )
    SELECT m.status_id AS id,CASE WHEN c.position=c.last THEN 'done'
      WHEN c.position=c.first THEN 'todo' ELSE 'progress' END AS "column"
    FROM board_column_statuses m JOIN lanes c ON c.id=m.column_id
    WHERE m.board_id=$1
    UNION ALL
    SELECT m.status_id AS id,'todo' AS "column"
    FROM board_column_statuses m JOIN board_columns c ON c.id=m.column_id
    WHERE m.board_id=$1 AND c.backlog`, [boardId]);
  return new Map(rows.map(({id, column}) => [id, column]));
}
