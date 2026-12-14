import type {Field, QueryFallbackScope, QueryFieldPredicate} from './fields';
import {backfillReady, backfillTailSql, compactIssueRowsBackfill} from '../../core';
import {statusCategoryDatesBackfill} from './history-backfill';
import {projectCategoryField} from './project-category';

const comparisons = ['=', '!=', 'IN', 'NOT IN'] as const;
const emptiness = ['IS EMPTY', 'IS NOT EMPTY'] as const;
const noSuggestions = 'SELECT NULL::text AS value,NULL::text AS label WHERE FALSE';
const parentReadable = (visible: QueryFieldPredicate['visiblePeer']) =>
  '(i.parent_id IS NOT NULL AND ' + visible('i.parent_id') + ')';

function parentProject({operator, operands, bind, allowedProjects, visiblePeer, invalid, constantSortValue, projectIdSql}: QueryFieldPredicate) {
  const present = parentReadable(visiblePeer);
  if (operator === 'IS EMPTY') return 'NOT ' + present;
  if (operator === 'IS NOT EMPTY') return present;
  if (!comparisons.some(supported => supported === operator)) invalid('fieldOperator');
  const names = operands.map(operand => {
    if (operand.args) invalid('fieldFunction', operand);
    return operand.token.text.toLowerCase();
  });
  const list = bind(names) + '::text[]';
  const projects = `SELECT p.id FROM projects p JOIN (${allowedProjects('issue.view')}) allowed USING(id)
    WHERE p.id IN (SELECT project_id FROM project_keys WHERE key IN (SELECT upper(name) FROM unnest(${list}) name))
      OR p.id::text=ANY(${list}) OR lower(p.name)=ANY(${list})`;
  const negative = operator === '!=' || operator === 'NOT IN';
  if (!negative && projectIdSql)
    constantSortValue?.('parentProject', '(SELECT key FROM projects WHERE id=' + projectIdSql + ')');
  return 'CASE WHEN ' + present + ' THEN i.project_id ' + (negative ? 'NOT IN' : 'IN') + ' (' + projects + ') END';
}

const parentProjectField: Field = {
  kind: 'string', expression: 'p.key', relatedIssues: true, countPageMatches: true, heapOrder: true, heapPage: true,
  compactRows: true,
  operators: [...comparisons, ...emptiness], predicate: parentProject, suggestions: noSuggestions,
  sort: (_projects, {constraints, visiblePeer}) => constraints('parentProject').constant ??
    'CASE WHEN ' + parentReadable(visiblePeer) + ' THEN p.key END',
};

function legacyStatusJoin({
  issues,projectId,selected,dateFloor,restrict,preferSequentialHistory,withRelation,
}: QueryFallbackScope) {
  // A mandatory lower bound can omit earlier entries. Neither the final
  // category change nor a recategorization that qualifies can depend on them.
  const history = "h.field='statusId' AND h.old_value<>h.new_value";
  if (!dateFloor) preferSequentialHistory();
  // The compact projection carries exact project membership. Use the issue
  // heap for this lookup until the projection's own backfill has committed.
  const compact = `EXISTS (SELECT FROM core_backfills WHERE name='${compactIssueRowsBackfill}' AND completed_at IS NOT NULL)`;
  const member = projectId ? `CASE WHEN ${compact}
    THEN h.issue_id IN (SELECT id FROM query_document_issue_rows WHERE project_id=${projectId})
    ELSE h.issue_id IN (SELECT id FROM issues WHERE project_id=${projectId}) END`
    : `h.issue_id IN (SELECT id FROM (${issues}) candidate WHERE NOT query_status_dates_copied)`;
  const membership = selected || !dateFloor ? 'AND ' + member : '';
  const dates = `
      WITH categories AS MATERIALIZED (
        SELECT jsonb_object_agg(coalesce(s.id,p.id)::text,
          CASE WHEN p.id IS NULL THEN s.category ELSE p.category END) AS by_id
        FROM issue_statuses s FULL JOIN query_preserved_status_categories p USING(id)
      )
      SELECT h.issue_id,max(h.created_at) AS entered_at,
        max(h.created_at) FILTER (WHERE
          ((SELECT by_id FROM categories) ->> (h.old_value #>> '{}')) <>
          ((SELECT by_id FROM categories) ->> (h.new_value #>> '{}'))
        ) AS category_changed_at
      FROM issue_history h
      WHERE ${history} AND ${backfillTailSql(statusCategoryDatesBackfill,'h.issue_id')}
        ${membership}
        ${dateFloor ? 'AND h.created_at>=' + dateFloor : ''}
      GROUP BY h.issue_id`;
  // A date-bound scan independent of the issue selection can feed both the
  // date comparison and the candidate set for the other legacy aggregates.
  const relation = dateFloor && !selected ? withRelation('query_recent_status_dates', () => dates) : undefined;
  if (dateFloor) {
    const changed = relation
      ? 'SELECT issue_id FROM ' + relation + ' WHERE category_changed_at>=' + dateFloor
      : `SELECT h.issue_id FROM issue_history h WHERE ${history} AND h.created_at>=${dateFloor}`;
    restrict(`(i.created_at>=${dateFloor} OR i.status_category_changed_at>=${dateFloor}
      OR i.status_id IN (SELECT id FROM issue_statuses WHERE query_category_changed_at>=${dateFloor})
      OR (NOT i.query_status_dates_copied AND i.id IN (${changed})))`);
  }
  return `JOIN issue_statuses category_status ON category_status.id=i.status_id
    LEFT JOIN ${relation ?? '(' + dates + ')'} legacy_dates
      ON legacy_dates.issue_id=i.id AND NOT i.query_status_dates_copied`;
}

export const projectAndStatusFields: Record<string, Field> = {
  category: projectCategoryField,
  parentProject: parentProjectField,
  parentSpace: parentProjectField,
  storyPoints: {
    kind: 'number', decimal: true, expression: 'i.story_points', column: {expression: 'i.story_points'},
    history: {key: 'storyPoints'}, countPageMatches: true, heapOrder: true,
  },
  statusCategoryChangedDate: {
    kind: 'date',
    get expression() {
      if (backfillReady(statusCategoryDatesBackfill))
        return 'query_effective_category_date(i.created_at,i.query_status_entered_at,i.status_category_changed_at,s.query_category_changed_at)';
      return `query_effective_category_date(i.created_at,
        CASE WHEN i.query_status_dates_copied THEN i.query_status_entered_at ELSE legacy_dates.entered_at END,
        CASE WHEN i.query_status_dates_copied THEN i.status_category_changed_at ELSE legacy_dates.category_changed_at END,
        category_status.query_category_changed_at)`;
    },
    join: 'JOIN (SELECT id,query_category_changed_at FROM issue_statuses OFFSET 0) s ON s.id=i.status_id',
    get scopedJoin() { return backfillReady(statusCategoryDatesBackfill) ? undefined : legacyStatusJoin; },
    fallbackPageColumns: ['status_id','query_status_dates_copied','query_status_entered_at','status_category_changed_at'],
    countPageMatches: true, heapOrder: true,
  },
};
