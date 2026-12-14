import type {QueryService} from '../query';
import {calendarMonthLimit} from './calendar-window';

type Prepare = Parameters<Parameters<QueryService['matchSnapshot']>[1]>[1];
type Plan = Pick<Awaited<ReturnType<Prepare>>, 'hasFilter' | 'hasProjectFilter' | 'indexedCandidates' |
  'indexedPage' | 'rowPredicate' | 'selectSourceProbe' | 'selectIndexedSourceProbe'>;

const probeLimit = 5 * (calendarMonthLimit + 1);
export const calendarSourceRows = 'calendar_source';

export function calendarProjectBounds(projects: string) {
  // The largest stored issue number is a bound even after an import leaves
  // the allocator behind. A missing project contributes zero work.
  return `SELECT source_project.id AS project_id,coalesce(last_issue.number,0) AS last_number
    FROM unnest(${projects}::uuid[]) source_project(id) LEFT JOIN LATERAL (
      SELECT number FROM issues WHERE project_id=source_project.id ORDER BY number DESC LIMIT 1
    ) last_issue ON true`;
}

export function calendarSourceProbe(
  plan: Plan, projects: string, projection: string, predicate: string, hasDates = 'true',
) {
  const indexed = plan.selectIndexedSourceProbe;
  const partitioned = plan.hasProjectFilter && !plan.indexedCandidates && !plan.indexedPage;
  const rowFilter = plan.hasFilter && plan.rowPredicate;
  if (!indexed && !partitioned && !rowFilter) return {ctes: '', sparse: 'false'};
  // Check the last stored number before opening a project range under stale
  // statistics. Imported or retained issues can outpace an allocation counter.
  const projectIds = `(${projects}::uuid[])`;
  const sourceSize = partitioned ? `calendar_source_size AS MATERIALIZED (
      WITH RECURSIVE remaining(position,budget) AS (
        VALUES (0,${probeLimit})
        UNION ALL
        SELECT position+1,budget-coalesce((
          SELECT number FROM issues WHERE project_id=${projectIds}[position+1] ORDER BY number DESC LIMIT 1
        ),0)
        FROM remaining WHERE budget>=0 AND position<cardinality(${projectIds})
      )
      SELECT min(budget)>=0 AS small FROM remaining
    ), ` : '';
  const projectsFit = '(SELECT small FROM calendar_source_size)';
  const withinBudget = partitioned && !indexed ? projectsFit : 'true';
  const projectRows = `i.number BETWEEN 1 AND ${probeLimit}`;
  const byProject = () => `SELECT matched.* FROM unnest(${projects}::uuid[]) source_project(id) CROSS JOIN LATERAL
    (${plan.selectSourceProbe(projection, `(${predicate}) AND ${projectRows}`, 'source_project.id')}) matched`;
  // Keep the small-project path even when another indexed predicate is
  // available. A common label might occur across many unrelated projects.
  const source = partitioned && indexed
    ? `SELECT * FROM (${byProject()}) project_matches WHERE ${projectsFit}
       UNION ALL SELECT * FROM (${indexed(projection, predicate, projects + '::uuid[]')}) index_matches WHERE NOT ${projectsFit}`
    : partitioned ? byProject() : indexed ? indexed(projection, predicate, projects + '::uuid[]')
      : plan.selectSourceProbe(projection, predicate);
  return {
    ctes: `${sourceSize}${calendarSourceRows} AS MATERIALIZED (
      SELECT * FROM (${source}) candidates WHERE ${withinBudget} AND (${hasDates})
      LIMIT ${probeLimit + 1}
    ), `,
    sparse: `(${withinBudget} AND (SELECT count(*) FROM ${calendarSourceRows})<=${probeLimit})`,
  };
}
