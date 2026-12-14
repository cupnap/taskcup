import assert from 'node:assert/strict';
import type {Pool} from 'pg';
import {reviewKeys} from './query-review-dataset';

type Field = 'type' | 'status' | 'priority';
type Operator = '>' | '>=' | '<' | '<=';
const fields = {type: 'Задача', status: 'В работе', priority: 'Средний'} as const;
const operators: Record<Operator, (ordering: number) => boolean> = {
  '>': ordering => ordering > 0,
  '>=': ordering => ordering >= 0,
  '<': ordering => ordering < 0,
  '<=': ordering => ordering <= 0,
};

// The historical fingerprints use alphabetical comparisons. Resolve the twelve
// intentionally changed cases against positions on the same small key fixture
// and keep its Boolean clauses, readable scope, ordering and exact page checks.
export async function reviewOrderedConstants(pool: Pool) {
  const keys = reviewKeys.slice('key IN ('.length, -1).split(', ');
  const {rows} = await pool.query<{key: string} & Record<Field, number | null>>(`
    SELECT lookup.key,
      (row(itype.position,itype.id)>row(task.position,task.id))::int
        -(row(itype.position,itype.id)<row(task.position,task.id))::int AS type,
      (row(status.position,status.id)>row(active.position,active.id))::int
        -(row(status.position,status.id)<row(active.position,active.id))::int AS status,
      (row(priority.position,priority.id)>row(medium.position,medium.id))::int
        -(row(priority.position,priority.id)<row(medium.position,medium.id))::int AS priority
    FROM unnest($1::text[]) lookup(key)
    JOIN projects p ON p.key=split_part(lookup.key,'-',1)
    JOIN issues i ON i.project_id=p.id AND i.number=split_part(lookup.key,'-',2)::int
    JOIN issue_types itype ON itype.id=i.type_id
    JOIN issue_statuses status ON status.id=i.status_id
    JOIN issue_priorities priority ON priority.id=i.priority_id
    LEFT JOIN issue_types task ON task.project_id=p.id AND task.name=$2
    LEFT JOIN issue_statuses active ON active.project_id=p.id AND active.name=$3
    CROSS JOIN issue_priorities medium
    WHERE medium.name=$4`, [keys, fields.type, fields.status, fields.priority]);
  assert.ok(rows.length > 10);
  assert.equal(new Set(rows.map(({key}) => key)).size, rows.length);
  return (name: string, query: string) => {
    const [field, operator] = name.split(' ') as [Field, Operator];
    if (!Object.hasOwn(fields, field) || !Object.hasOwn(operators, operator)) return undefined;
    const clause = name + ' "' + fields[field] + '"';
    assert.ok(query.includes(clause), query);
    const matching = rows.filter(row => row[field] !== null && operators[operator](row[field])).map(({key}) => key);
    return query.replace(clause, 'key IN (' + (matching.length ? matching.join(', ') : 'FLEET-2147483647') + ')');
  };
}
