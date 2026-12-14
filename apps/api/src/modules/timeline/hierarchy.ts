import type {TimelineRow, TimelineSettings} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import type {SprintAssignment} from './sprints';

export type Work = Pick<TimelineRow,'id'|'parentId'|'hierarchyLevel'|'startDate'|'dueDate'|'sprintId'|'status'>;
export type Rollup = Pick<TimelineRow,'progress'|'rolledUpStart'|'rolledUpEnd'>;
export type Scheduling = TimelineSettings['childScheduling'];

export const emptyRollup = (): Rollup => ({rolledUpStart:null,rolledUpEnd:null,progress:{done:0,total:0}});

export function effectiveDates(
  row: Pick<Work, 'hierarchyLevel'|'startDate'|'dueDate'>, scheduling: Scheduling,
  rollup?: Rollup, sprint?: SprintAssignment,
) {
  if (row.hierarchyLevel < 0 || (row.hierarchyLevel === 0 && scheduling === 'off')) return {start:null,end:null};
  const dates = scheduling === 'sprints' && row.hierarchyLevel === 0 ? sprint?.sprintDates : undefined;
  const start = dates?.startDate ?? row.startDate ?? rollup?.rolledUpStart ?? null;
  const end = dates?.endDate ?? row.dueDate ?? rollup?.rolledUpEnd ?? null;
  return {start: start ?? end, end: start && end && end < start ? start : end ?? start};
}

export async function descendants(
  client: PoolClient, withSql: string, values: unknown[], rootIds: string[],
) {
  if (!rootIds.length) return [];
  const roots = '$' + (values.length + 1);
  const fields = 'id,parent_id,type_id,status_id,start_date,due_date,board_sprint_id';
  const {rows} = await client.query<Work>(withSql + `,
    tree AS (
      SELECT ${fields} FROM visible WHERE id=ANY(${roots}::uuid[])
      UNION
      SELECT child.* FROM tree
      CROSS JOIN LATERAL (SELECT ${fields} FROM visible WHERE parent_id=tree.id OFFSET 0) child
    )
    SELECT i.id,i.parent_id AS "parentId",t.hierarchy_level AS "hierarchyLevel",st.category AS status,
      i.start_date::text AS "startDate",i.due_date::text AS "dueDate",i.board_sprint_id AS "sprintId"
    FROM tree i JOIN issue_types t ON t.id=i.type_id
    JOIN issue_statuses st ON st.id=i.status_id`, [...values,rootIds]);
  return rows;
}

export function aggregateWork(work: Work[], scheduling: Scheduling, assignments: ReadonlyMap<string,SprintAssignment>) {
  return aggregateHierarchy(work,(row,children) => effectiveDates(row,scheduling,children,assignments.get(row.id)));
}

export function aggregateHierarchy<Row extends Pick<Work,'id'|'parentId'|'hierarchyLevel'|'status'>>(
  work: readonly Row[],
  dates: (row:Row,children:Rollup|undefined) => {start:string|null;end:string|null},
) {
  const byId = new Set(work.map(row => row.id));
  const stats = new Map<string,Rollup>();
  // Hierarchy levels are strictly increasing towards the root, so each
  // child contributes once with the same effective date span it draws.
  for (const row of [...work].sort((a,b) => a.hierarchyLevel - b.hierarchyLevel)) {
    if (!row.parentId || !byId.has(row.parentId)) continue;
    const children = stats.get(row.id);
    const {start,end} = dates(row,children);
    const parent = stats.get(row.parentId) ?? emptyRollup();
    parent.progress.total += 1 + (children?.progress.total ?? 0);
    parent.progress.done += Number(row.status === 'done') + (children?.progress.done ?? 0);
    if (start && (!parent.rolledUpStart || start < parent.rolledUpStart)) parent.rolledUpStart = start;
    if (end && (!parent.rolledUpEnd || end > parent.rolledUpEnd)) parent.rolledUpEnd = end;
    stats.set(row.parentId, parent);
  }
  return stats;
}
