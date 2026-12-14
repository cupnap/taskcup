import { backfillReady, projectRoleHoldersSql } from '../../core';
import { guestDirectoryFilter } from '../../core/guest-access';
import { registeredPerson } from '../../core/selectable-people';
import { checklistSummaryBackfill } from './document-backfill';
import { registerQueryField, type QueryFieldPredicate, type QueryValueRule } from './fields';
import type { Comparison, Operand } from './parser';

// Checklist items of issue descriptions are synchronized into issue_checklist_items.
// Every predicate is correlated with a visible issue i, so hidden issues never match.
const setOperators = ['=', '!=', 'IN', 'NOT IN', 'IS EMPTY', 'IS NOT EMPTY'] as const;
const rangeOperators = ['=', '<', '<=', '>', '>=', 'IS EMPTY', 'IS NOT EMPTY'] as const;
const numberOperators = ['=', '!=', '<', '<=', '>', '>=', 'IS EMPTY', 'IS NOT EMPTY'] as const;

const isEmptyWord = (operand: Operand | undefined) =>
  operand?.token.kind === 'word' && !operand.args && operand.token.text.toUpperCase() === 'EMPTY';

function emptiness(c: QueryFieldPredicate, allowed: readonly Comparison[]) {
  if (!allowed.includes(c.operator)) c.invalid('fieldOperator');
  if (c.operator === 'IS EMPTY' || (c.operator === '=' && isEmptyWord(c.operands[0]))) return 'empty';
  if (c.operator === 'IS NOT EMPTY' || (c.operator === '!=' && isEmptyWord(c.operands[0]))) return 'filled';
}
const negative = (operator: Comparison) => operator === '!=' || operator === 'NOT IN';
// Under NOT an issue without a checklist must count as a non-match, not as unknown.
const known = (c: QueryFieldPredicate, sql: string) => c.negated ? 'coalesce(' + sql + ',false)' : sql;

// The issue row keeps floor(100*done/total) and the earliest due date of an open
// item for ordering, plus the distinct, sorted dates of every open item.
const checklistSummary = () => backfillReady(checklistSummaryBackfill) ? {
  progress: 'i.checklist_progress', due: 'i.checklist_due', dates: 'i.checklist_due_dates', join: undefined,
} : {
  progress: 'legacy_checklist.progress', due: '(legacy_checklist.dates)[1]', dates: 'legacy_checklist.dates',
  join: `LEFT JOIN (
    SELECT issue_id,floor(100.0*count(*) FILTER (WHERE done)/count(*))::smallint AS progress,
      array_agg(DISTINCT due_date ORDER BY due_date) FILTER (WHERE NOT done AND due_date IS NOT NULL) AS dates
    FROM issue_checklist_items GROUP BY issue_id
  ) legacy_checklist ON legacy_checklist.issue_id=i.id`,
};

function checklistState(c: QueryFieldPredicate) {
  const {progress} = checklistSummary();
  const states: Record<string, string> = {open: progress + '<100', done: progress + '=100', none: progress + ' IS NULL'};
  const empty = emptiness(c, setOperators);
  if (empty === 'empty') return states.none!;
  if (empty) return progress + ' IS NOT NULL';
  const names = new Set(c.operands.map((operand) => {
    const name = operand.token.text.toLowerCase();
    if (operand.args) c.invalid('fieldFunction', operand);
    if (!states[name]) c.invalid('unknownValue', operand);
    return name;
  }));
  const matched = '(' + [...names].map((name) => states[name]).join(' OR ') + ')';
  return negative(c.operator) ? '(NOT coalesce(' + matched + ',false))' : known(c, matched);
}

const visiblePerson: QueryValueRule = {person: {
  active: false,
  visible: (scope, id) => `SELECT FROM (
      SELECT DISTINCT i.project_id FROM (${scope}) i WHERE i.id=ANY(ARRAY(
        SELECT c.issue_id FROM issue_checklist_items c WHERE NOT c.done AND c.assignee_ids @> ARRAY[${id}]
      ))
    ) mentioned WHERE ${id} IN (${projectRoleHoldersSql('mentioned.project_id')})`,
}};

function checklistAssignee(c: QueryFieldPredicate) {
  const empty = emptiness(c, setOperators);
  // Build one set of issues even when many open items mention the same person.
  const members = (condition: string, exclude: boolean) =>
    '(i.id IN (SELECT c.issue_id FROM issue_checklist_items c WHERE NOT c.done AND ' + condition + ')) IS ' +
    (exclude ? 'NOT TRUE' : 'TRUE');
  if (empty) return members('cardinality(c.assignee_ids)>0', empty === 'empty');
  const people = c.operands.map((operand) => {
    if (operand.args) {
      if (operand.token.text.toLowerCase() !== 'currentuser' || operand.args.length) c.invalid('unknownFunction', operand);
      return 'ARRAY[' + c.bind(c.currentUserId) + '::uuid]';
    }
    c.checkValue(operand, visiblePerson);
    const value = c.bind(operand.token.text);
    return `ARRAY(SELECT u.id FROM users u WHERE (u.name=${value} OR u.id::text=lower(${value}))
      AND ${registeredPerson('u')} AND ${guestDirectoryFilter(c.bind(c.actorId), 'u.id')})`;
  });
  const condition = 'c.assignee_ids && (' + people.join(' || ') + ')';
  if (!negative(c.operator) && c.seedCandidates) {
    c.seedCandidates('SELECT DISTINCT c.issue_id FROM issue_checklist_items c WHERE NOT c.done AND ' + condition);
    return 'TRUE';
  }
  return members(condition, negative(c.operator));
}

function checklistDue(c: QueryFieldPredicate) {
  const {dates, due} = checklistSummary();
  const empty = emptiness(c, rangeOperators);
  if (empty) return due + (empty === 'empty' ? ' IS NULL' : ' IS NOT NULL');
  const date = c.date(c.operands[0]!);
  if (c.operator === '=') {
    return `(${dates} IS NOT NULL AND ${dates} @> ARRAY[${date}]::date[])`;
  }
  // Comparing against the first or last date tests whether any due date is in
  // the range and does not need to read or aggregate the checklist item rows.
  const extreme = c.operator.startsWith('<') ? due : dates + '[cardinality(' + dates + ')]';
  return known(c, extreme + ' ' + c.operator + ' ' + date);
}

function checklistProgress(c: QueryFieldPredicate) {
  const {progress} = checklistSummary();
  const empty = emptiness(c, numberOperators);
  if (empty) return progress + (empty === 'empty' ? ' IS NULL' : ' IS NOT NULL');
  const operand = c.operands[0]!;
  const text = operand.token.text;
  if (operand.args || !/^\d{1,3}$/.test(text) || Number(text) > 100) c.invalid('unknownValue', operand);
  const value = c.bind(Number(text)) + '::smallint';
  if (c.operator === '=') c.constantSortValue?.('checklistProgress', value);
  return progress + ' ' + c.operator + ' ' + value;
}

registerQueryField('checklist', {
  kind: 'string', expression: 'i.id', countPageMatches: true, pageScan: 'bitmap', sort: false, operators: setOperators, predicate: checklistState,
  get join() { return checklistSummary().join; },
  suggestions: "SELECT state AS value,state AS label FROM unnest(ARRAY['open','done','none']) state",
});
registerQueryField('checklistAssignee', {
  kind: 'user', expression: 'i.id', countPageMatches: true, pageScan: 'bitmap', sort: false, operators: setOperators, predicate: checklistAssignee,
  compactRows: true,
  suggestions: (_projects, {guestScope}) => `SELECT u.id::text AS value,u.name AS label FROM visible i
    JOIN issue_checklist_items c ON c.issue_id=i.id AND NOT c.done
    CROSS JOIN LATERAL unnest(c.assignee_ids) mentioned(id) JOIN users u ON u.id=mentioned.id
    WHERE ${registeredPerson('u')} AND u.id IN (${projectRoleHoldersSql('i.project_id')})
      ${guestScope ? 'AND ' + guestScope('u.id') : ''}`,
});
registerQueryField('checklistDue', {
  kind: 'date', get expression() { return checklistSummary().due; }, get join() { return checklistSummary().join; },
  countPageMatches: true, pageScan: 'bitmap', operators: rangeOperators, predicate: checklistDue,
});
registerQueryField('checklistProgress', {
  kind: 'number', get expression() { return checklistSummary().progress; }, get join() { return checklistSummary().join; },
  sort: (_projects, {constraints}) => constraints('checklistProgress').constant ?? checklistSummary().progress,
  countPageMatches: true, pageScan: 'bitmap', operators: numberOperators, predicate: checklistProgress,
});
