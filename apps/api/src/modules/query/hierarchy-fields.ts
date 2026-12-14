import {issueKeySchema} from '@taskcup/shared';
import type {QuerySetFunction, QuerySetFunctionDefinition} from './fields';

// Readable parents with their keys. The fence keeps one primary key probe per
// parent: with a LIMIT there, stale estimates walked a wide issue index once
// per parent. A parent row can repeat only with identical values.
export function parentKeyRows(issueIds?: string) {
  const parents = issueIds ? 'SELECT DISTINCT parent_id FROM issues WHERE id=ANY(' + issueIds + ') AND parent_id IS NOT NULL' : `
  WITH RECURSIVE parent_ids(parent_id) AS (
    (SELECT parent_id FROM issues WHERE parent_id IS NOT NULL ORDER BY parent_id LIMIT 1)
    UNION ALL
    SELECT next.parent_id FROM parent_ids previous
    CROSS JOIN LATERAL (
      SELECT parent_id FROM issues WHERE parent_id>previous.parent_id ORDER BY parent_id LIMIT 1
    ) next
  ) SELECT parent_id FROM parent_ids`;
  return `SELECT DISTINCT peer.id,project.key || '-' || peer.number AS key FROM (${parents}) candidate
  JOIN LATERAL (SELECT id,number,project_id FROM related_visible WHERE id=candidate.parent_id OFFSET 0) peer ON true
  JOIN projects project ON project.id=peer.project_id`;
}
export function parentKeyLookup(issueIds?: string) {
  return `LEFT JOIN (
  ${parentKeyRows(issueIds)}
) parent ON parent.id=i.parent_id`;
}
export const parentKeyJoin = parentKeyLookup();

const indexedFrontierSize = 512;
const indexedChildCount = 4096;
const findDescendants: QuerySetFunction = ({args,token}, {bind,invalid,lookup}) => {
  const key = issueKeySchema.safeParse(args[0]?.text);
  if (args.length !== 1 || !key.success) return invalid('unknownFunction',{token});
  const [project, number] = key.data.split('-');
  // A small frontier can probe the parent index. A wide frontier is a
  // membership set: comparing the array at every child is quadratic if
  // stale statistics make PostgreSQL choose a heap scan. Materialize the
  // parents before hashing them, once per level.
  const result = lookup(`
    WITH RECURSIVE descendants(ids,level,is_root) AS (
      SELECT ARRAY[root.id],t.hierarchy_level,true FROM related_compact_visible root
      JOIN issue_types t ON t.id=root.type_id
      WHERE root.id=(SELECT id FROM issues
        WHERE project_id=(SELECT project_id FROM project_keys WHERE key=${bind(project)}::text)
          AND number=${bind(Number(number))}::int)
      UNION ALL
      SELECT children.ids,(parent.level-1)::smallint,false FROM descendants parent
      CROSS JOIN LATERAL (
        WITH frontier AS MATERIALIZED (
          SELECT unnest(parent.ids) AS id WHERE cardinality(parent.ids)>${indexedFrontierSize}
        ),
        candidates AS MATERIALIZED (
          SELECT id FROM issues WHERE cardinality(parent.ids)<=${indexedFrontierSize}
            AND parent_id IS NOT NULL AND parent_id=ANY(parent.ids)
        ),
        few_children AS (
          SELECT count(*)<=${indexedChildCount} AS use_index
          FROM (SELECT FROM candidates LIMIT ${indexedChildCount + 1}) bounded
        )
        SELECT array_agg(id) AS ids FROM (
          SELECT child.id FROM related_compact_visible child
          WHERE cardinality(parent.ids)<=${indexedFrontierSize} AND (SELECT use_index FROM few_children)
            AND child.id=ANY(ARRAY(SELECT id FROM candidates))
          UNION ALL
          SELECT child.id FROM related_compact_visible child
          WHERE cardinality(parent.ids)<=${indexedFrontierSize} AND NOT (SELECT use_index FROM few_children)
            AND (child.id IN (SELECT id FROM candidates)) IS TRUE
          UNION ALL
          SELECT child.id FROM related_compact_visible child
          WHERE cardinality(parent.ids)>${indexedFrontierSize} AND child.parent_id IS NOT NULL
            AND (child.parent_id IN (SELECT id FROM frontier)) IS TRUE
        ) matched
      ) children
      WHERE parent.level>-1 AND children.ids IS NOT NULL
    )
    SELECT unnest(ids) AS issue_id FROM descendants WHERE NOT is_root`);
  return `(i.id IN (SELECT issue_id FROM ${result})) IS TRUE`;
};

const descendantOperators = ['=', '!=', 'IN', 'NOT IN'] as const;
const descendants: QuerySetFunctionDefinition = {
  withArguments: findDescendants,
  operators: descendantOperators,
  relatedIssues: true,
  compactRows: true,
};
export const hierarchyCompletionFunctions = [{template:'descendantsOf("")',operators:descendantOperators}];
export const hierarchySetFunctions = new Map([
  ['descendantsof', descendants],
  ['portfoliochildissuesof', descendants],
  ['portfoliochildworkitemsof', descendants],
]);
