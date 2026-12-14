import type {BoardIssue} from '@taskcup/shared';
import type {IssueConnection} from '../issues';

type DatedCard = BoardIssue & {columnEnteredAt?: string | null};

// Only IDs already selected through the board's visibility-filtered page are
// supplied here. The status history probe therefore never runs on candidates
// discarded by pagination or permissions.
export async function presentColumnAge(client: IssueConnection, boardId: string, items: BoardIssue[]) {
  const cards: DatedCard[] = items.flatMap(item => [item, ...(item.subtasks ?? [])]);
  if (!cards.length) return;
  const {rows} = await client.query<{id: string; enteredAt: Date | null}>(
    `WITH mappings AS MATERIALIZED (
      SELECT column_id, array_agg(status_id::text) AS status_ids
      FROM board_column_statuses WHERE board_id=$1 GROUP BY column_id
    ), selected AS MATERIALIZED (
      SELECT i.id,i.created_at,i.query_status_entered_at,m.column_id,g.status_ids
      FROM jsonb_to_recordset($2::jsonb) AS snapshot(id uuid,status_id uuid,column_id uuid)
      JOIN issues i ON i.id=snapshot.id AND i.status_id=snapshot.status_id
      LEFT JOIN board_column_statuses m ON m.board_id=$1 AND m.status_id=i.status_id
      LEFT JOIN mappings g ON g.column_id=m.column_id
      WHERE m.column_id IS NOT DISTINCT FROM snapshot.column_id
    )
    SELECT i.id,CASE WHEN i.column_id IS NULL THEN NULL
      WHEN cardinality(i.status_ids)=1 THEN coalesce(i.query_status_entered_at,i.created_at)
      ELSE coalesce(entry.created_at,i.created_at) END AS "enteredAt"
    FROM selected i LEFT JOIN LATERAL (
      SELECT h.created_at FROM issue_history h
      WHERE cardinality(i.status_ids)>1 AND h.issue_id=i.id AND h.field='statusId'
        AND h.new_value #>> '{}' = ANY(i.status_ids)
        AND NOT coalesce(h.old_value #>> '{}' = ANY(i.status_ids),false)
      ORDER BY h.created_at DESC,h.id DESC LIMIT 1
    ) entry ON true`,
    [boardId, JSON.stringify(cards.map(({id,statusId,columnId}) => ({id,status_id:statusId,column_id:columnId})))],
  );
  const dates = new Map(rows.map(({id, enteredAt}) => [id, enteredAt?.toISOString() ?? null]));
  for (const card of cards) card.columnEnteredAt = dates.get(card.id) ?? null;
}
