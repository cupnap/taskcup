import {worklogDurationParts} from '@taskcup/shared';
import {queryMembersSql, registerQueryField, type QueryField, type QueryFieldContext, type QueryFieldPredicate} from '../query';
import {worklogEntryProject, worklogEntryProjectJoin, worklogIssueTotalsReady, worklogTimeColumns, worklogTimeJoins} from './read-model';
import {aggregateTimeFromMap, childTotalsByIssue} from './totals';

type Operand = QueryFieldPredicate['operands'][number];
const equal = ['=', '!=', 'IN', 'NOT IN'] as const;
const empty = ['IS EMPTY', 'IS NOT EMPTY'] as const;
const comparisons = ['<', '<=', '>', '>='] as const;
const numeric = [...equal, ...empty, ...comparisons] as const;

function operator(context: QueryFieldPredicate) {
  if (context.operator === '!=' || context.operator === 'IN' || context.operator === 'NOT IN') return '=';
  return context.operator;
}
function emptyOperand(context: QueryFieldPredicate) {
  const value = context.operands[0];
  return value?.token.kind === 'word' && !value.args && value.token.text.toUpperCase() === 'EMPTY';
}
function negative(context: QueryFieldPredicate) {
  return context.operator === '!=' || context.operator === 'NOT IN' || context.operator === 'IS NOT EMPTY';
}
function emptyComparison(context: QueryFieldPredicate) {
  return context.operator.startsWith('IS ') || (['=', '!='].includes(context.operator) && emptyOperand(context));
}

function duration(context: QueryFieldPredicate, value: Operand) {
  const parts = !value.args && value.token.text.length <= 120 && worklogDurationParts(value.token.text);
  if (!parts) return context.invalid('integer', value);
  const {w, d, h, m, fallback} = parts;
  const fixed = context.bind(h * 3600 + m * 60);
  if (!w && !d && !fallback) return 'round(' + fixed + '::numeric)::bigint';
  const weeks = context.bind(w), days = context.bind(d), defaultValue = context.bind(fallback);
  return `(SELECT round(${fixed}::numeric+(${weeks}::numeric*days_per_week+${days}::numeric)*hours_per_day*3600
    +${defaultValue}::numeric*CASE default_unit WHEN 'week' THEN days_per_week*hours_per_day*3600
      WHEN 'day' THEN hours_per_day*3600 WHEN 'hour' THEN 3600 ELSE 60 END)::bigint FROM worklog_settings)`;
}

function numericPredicate(
  context: QueryFieldPredicate, expression: string, read: (operand: Operand) => string,
) {
  if (emptyComparison(context)) return expression + (negative(context) ? ' IS NOT NULL' : ' IS NULL');
  const cmp = operator(context);
  const values = context.operands.map(read);
  const condition = values.length > 1
    ? `${expression} IN (${values.join(',')})`
    : `${expression} ${cmp} ${values[0]}`;
  return negative(context) ? 'NOT (' + condition + ')' : condition;
}

function addNumber(
  name: string, field: keyof ReturnType<typeof worklogTimeColumns> | ((context: QueryFieldContext, ready: boolean) => string),
  options: {label?: string; unitless?: boolean} = {},
) {
  const expression = (_allowed: QueryFieldPredicate['allowedProjects'], context: QueryFieldContext) => {
    const ready = worklogIssueTotalsReady();
    return typeof field === 'string' ? worklogTimeColumns(ready)[field] : field(context, ready);
  };
  const projectionJoin = () => worklogIssueTotalsReady() ? undefined :
    'LEFT JOIN worklog_estimates worklog_e ON worklog_e.issue_id=i.id ' +
      'LEFT JOIN worklog_projection_spent worklog_s ON worklog_s.issue_id=i.id';
  registerQueryField(name, {
    kind: 'number', expression: 'i.id', label: 'worklog.' + (options.label ?? name),
    scopedJoin(scope) {
      if (worklogIssueTotalsReady()) return;
      const estimatesRequired = scope.requiresValue('workRatio');
      if (estimatesRequired) scope.restrict(`(CASE WHEN i.worklog_spent_initialized THEN i.worklog_original<>0
        ELSE i.id IN (SELECT issue_id FROM worklog_estimates WHERE original_seconds<>0) END)`);
      return worklogTimeJoins(false,'i',false,{
        candidates: estimatesRequired && !scope.selected ? undefined : scope.issues, estimatesRequired,
      });
    },
    fallbackPageColumns: typeof field === 'string'
      ? ['worklog_spent_initialized','worklog_original','worklog_remaining','worklog_spent','worklog_ratio'] : undefined,
    get heapOrder() { return !worklogIssueTotalsReady(); },
    countPageMatches: true, get pageScan() { return worklogIssueTotalsReady() ? 'bitmap' : undefined; }, emptyAwareNegation: true,
    sort: (allowed, context) => context.constraints(name).constant ?? expression(allowed, context),
    operators: numeric,
    column: {join: projectionJoin, expression: (allowed, context) => {
      if (!worklogIssueTotalsReady()) context.withRelation('worklog_projection_spent', () => `
        SELECT issue_id,sum(seconds) AS spent_seconds FROM worklog_entries
        ${context.pageIssueIds ? 'WHERE issue_id=ANY(' + context.pageIssueIds + '::uuid[])' : ''}
        GROUP BY issue_id`);
      return '(' + expression(allowed, context) + ')::float8';
    }},
    predicate(context) {
      if (!(numeric as readonly string[]).includes(context.operator)) return context.invalid('integer');
      const sql = expression(context.allowedProjects, {...context, actorId: () => context.bind(context.actorId), audience: queryAudience(context)});
      return numericPredicate(context, sql, value => {
        if (options.unitless && (value.args || !/^\d{1,15}$/.test(value.token.text))) return context.invalid('integer', value);
        const operand = options.unitless ? context.bind(Number(value.token.text)) + '::bigint' : duration(context, value);
        if (context.operator === '=') context.constantSortValue?.(name, operand);
        return operand;
      });
    },
  });
}

for (const name of ['originalEstimate', 'timeOriginalEstimate'])
  addNumber(name, 'original', {label: 'originalEstimate'});
for (const name of ['remainingEstimate', 'timeEstimate'])
  addNumber(name, 'remaining', {label: 'remainingEstimate'});
addNumber('timeSpent', 'spent');
addNumber('workRatio', 'ratio', {unitless: true});
for (const field of ['OriginalEstimate', 'RemainingEstimate', 'TimeSpent'] as const)
  addNumber('aggregate' + field, (context, ready) => {
    const totals = context.withRelation('worklog_subtask_map', () => childTotalsByIssue(context.visibleIssues(), ready, context.pageIssueIds));
    return aggregateTimeFromMap(field, totals, ready);
  });

type LogField = 'worklogAuthor' | 'worklogDate' | 'worklogComment';
const logColumns = {worklogAuthor: 'u.name', worklogDate: 'wl.started_at', worklogComment: 'wl.comment'};

const restrictions = 'worklog_project_restrictions';
const projectRestrictions = (actor: string) => `SELECT id,token FROM projects
  CROSS JOIN LATERAL unnest(permission_subjects(${actor},id,false)) AS subjects(token)`;
const readableEntry = (issue?: string) =>
  `(w.restriction IS NULL OR (${worklogEntryProject('w', issue)},w.restriction) IN (SELECT id,token FROM ${restrictions}))`;

function readableEntries(context: QueryFieldContext) {
  context.withRelation(restrictions, () => projectRestrictions(context.actorId()));
  return readableEntry();
}

const queryAudience = ({actorId, guest, canRead}: QueryFieldPredicate) => ({actorId, guest, canRead});

function author(context: QueryFieldPredicate, operand: Operand, actor: string) {
  if (operand.args) {
    const fn = operand.token.text.toLowerCase();
    if (fn === 'currentuser' && !operand.args.length) return 'w.author_id=' + (context.currentUserId === context.actorId ? actor : context.bind(context.currentUserId));
    if (fn === 'membersof' && operand.args.length === 1 && ['IN', 'NOT IN'].includes(context.operator)) {
      return '(w.author_id IN (' + queryMembersSql(operand.args[0]!.text, context) +
        ') AND w.author_id IN (SELECT id FROM users WHERE active))';
    }
    return context.invalid('unknownFunction', operand);
  }
  const value = context.bind(operand.token.text);
  if (/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(operand.token.text))
    return `w.author_id=ANY(ARRAY(SELECT id FROM users WHERE id=${value}::text::uuid OR name=${value}))`;
  return `w.author_id=ANY(ARRAY(SELECT id FROM users WHERE name=${value}))`;
}

function calendarDate(context: QueryFieldPredicate, operand: Operand) {
  const text = operand.token.text.replace(/^(\d{4})\/(\d\d)\/(\d\d)$/, '$1-$2-$3');
  const start = context.date({...operand, token: {...operand.token, text}});
  const cmp = operator(context);
  if (operand.args || !/^\d{4}-\d\d-\d\d$/.test(text)) return 'w.started_at ' + cmp + ' ' + start;
  // QueryExecution configures TimeZone from the request actor. Calendar days
  // start at local midnight and can span 23 or 25 hours.
  const end = `(${start}+interval '1 day')`;
  if (cmp === '=') return `(w.started_at>=${start} AND w.started_at<${end})`;
  if (cmp === '>') return 'w.started_at >= ' + end;
  if (cmp === '<=') return 'w.started_at < ' + end;
  return 'w.started_at ' + cmp + ' ' + start;
}

function comment(context: QueryFieldPredicate, operand: Operand) {
  if (operand.args || !operand.token.text.trim()) return context.invalid('fullText', operand);
  return 'w.comment ILIKE ' + context.bind('%' + operand.token.text.replace(/[\\%_]/g, '\\$&') + '%');
}

function latestMatchingWorklogs(context: QueryFieldContext, name: LogField, from: string, match: string) {
  const field = name.toLowerCase();
  const value = name === 'worklogAuthor' ? 'author_id' : name === 'worklogDate' ? 'started_at' : 'comment';
  const matchingIds = 'SELECT w.issue_id ' + from + ' AND (' + match + ')';
  let input = from + ' AND w.issue_id=ANY(ARRAY(' + matchingIds + '))';
  if (!context.pageIssueIds) {
    // Use a single indexed range for dense results only when a bounded probe
    // establishes that the table has at most one heap block per three matches.
    const density = context.withRelation('worklog_sort_density_' + field, () => `
      SELECT (SELECT count(*) FROM (SELECT 1 ${from} AND (${match}) LIMIT probe.rows) sample)=probe.rows AS dense
      FROM (SELECT greatest(1,pg_relation_size('worklog_entries') / current_setting('block_size')::int * 3) AS rows) probe`);
    const dense = '(SELECT dense FROM ' + density + ')';
    const projection = 'SELECT w.issue_id,w.id,w.started_at,w.' + value + ' AS value,(' + match + ') AS matched ';
    const sparse = projection + input + ' AND NOT ' + dense;
    const scan = projection + from + " AND w.issue_id>='00000000-0000-0000-0000-000000000000'::uuid AND " + dense;
    input = 'FROM (' + sparse + ' UNION ALL ' + scan + ') w';
  } else {
    input = 'FROM (SELECT w.issue_id,w.id,w.started_at,w.' + value + ' AS value,true AS matched ' + input + ') w';
  }
  return context.withRelation('worklog_ordered_' + field, () => `
    SELECT w.issue_id,(array_agg(w.value ORDER BY w.started_at DESC,w.id DESC))[1] AS value
    ${input} GROUP BY w.issue_id HAVING bool_or(w.matched)`);
}

function addLogField(name: LogField, kind: 'user' | 'date' | 'string', operators: QueryField['operators']) {
  const user = name === 'worklogAuthor';
  const sortAlias = 'ordered_' + name.toLowerCase();
  const userAlias = sortAlias + '_user';
  const latestEntries = (context: QueryFieldContext, matches?: string) => {
    const readable = readableEntries(context);
    const relation = matches ? 'worklog_latest_' + name.toLowerCase() + '_matches' : 'worklog_latest';
    return context.withRelation(relation, () => `SELECT DISTINCT ON (w.issue_id) w.issue_id,w.author_id,w.started_at,w.comment
      FROM worklog_entries w ${worklogEntryProjectJoin('w')} WHERE ${readable}
      ${matches ? 'AND w.issue_id=ANY(ARRAY(' + matches + '))' : ''}
      ${context.pageIssueIds ? 'AND w.issue_id=ANY(' + context.pageIssueIds + '::uuid[])' : ''}
      ORDER BY w.issue_id,w.started_at DESC,w.id DESC`);
  };
  const lastValue = (_projects: QueryFieldPredicate['allowedProjects'], context: QueryFieldContext) => {
    const latest = latestEntries(context);
    const values = context.withRelation('worklog_latest_' + name.toLowerCase(), () =>
      `SELECT jsonb_object_agg(wl.issue_id::text,${logColumns[name]}) AS values
       FROM ${latest} wl ${user ? 'JOIN users u ON u.id=wl.author_id' : ''}`);
    const lookup = `((SELECT values FROM ${values})->>i.id::text)`;
    return `CASE WHEN (i.id IN (SELECT issue_id FROM ${latest})) IS TRUE
       THEN ${kind === 'date' ? lookup + '::timestamptz' : lookup} END`;
  };
  registerQueryField(name, {
    kind, expression: 'i.id', label: 'worklog.' + name, countPageMatches: true,
    pageScan: 'bitmap', heapPage: true, heapOrder: true, emptyAwareNegation: true, compactRows: true,
    sort(_projects, context) {
      const constraint = context.constraints(name);
      if (constraint.joined) return user ? userAlias + '.name' : sortAlias + '.value';
      const latest = latestEntries(context, constraint.filter);
      const relation = user ? context.withRelation('worklog_latest_authors', () =>
        `SELECT wl.issue_id,u.name FROM ${latest} wl JOIN users u ON u.id=wl.author_id`) : latest;
      return {relation, column: user ? 'name' : kind === 'date' ? 'started_at' : 'comment'};
    },
    operators, column: {expression: lastValue, ...(kind === 'date' && {date: 'time'})},
    suggestions: user ? (_projects, {actorId, guestScope}) => `WITH ${restrictions} AS MATERIALIZED (${projectRestrictions(actorId())})
      SELECT u.name AS value,u.name AS label FROM users u WHERE ${guestScope ? guestScope('u.id') + ' AND ' : ''}u.id IN (
        SELECT w.author_id FROM worklog_entries w JOIN visible i ON i.id=w.issue_id WHERE ${readableEntry('i')}
      )` : false,
    ...(user && {completionFunctions: [
      {template: 'currentUser()', operators: equal},
      {template: 'membersOf("")', operators: ['IN', 'NOT IN']},
    ]}),
    predicate(context) {
      if (!operators?.includes(context.operator)) return context.invalid(user ? 'unknownFunction' : 'fullText');
      let actor: string | undefined;
      const actorId = () => actor ??= context.bind(context.actorId);
      const fieldContext = {...context, actorId, audience: queryAudience(context)};
      const entrySource = `FROM worklog_entries w ${worklogEntryProjectJoin('w')} WHERE ${readableEntries(fieldContext)}
        ${context.pageIssueIds ? 'AND w.issue_id=ANY(' + context.pageIssueIds + ')' : ''}`;
      // Membership only needs one readable entry, independently of which entry
      // supplies the latest value for sorting and display.
      const from = 'SELECT w.issue_id ' + entrySource;
      const visible = '(i.id IN (' + from + ')) IS TRUE';
      if (emptyComparison(context)) return negative(context) ? visible : 'NOT (' + visible + ')';
      const matches = context.operands.map(value =>
        name === 'worklogAuthor' ? author(context, value, value.args ? actorId() : '')
          : name === 'worklogDate' ? calendarDate(context, value) : comment(context, value));
      const match = matches.join(' OR ');
      if (!negative(context) && !context.countOnly && context.addOrderedJoin) {
        const ordered = latestMatchingWorklogs(fieldContext, name, entrySource, match);
        const join = 'JOIN ' + ordered + ' ' + sortAlias + ' ON ' + sortAlias + '.issue_id=i.id' + (user
          ? ' JOIN users ' + userAlias + ' ON ' + userAlias + '.id=' + sortAlias + '.value' : '');
        if (context.addOrderedJoin(name, join, 'SELECT issue_id FROM ' + ordered)) return 'TRUE';
      }
      const matchingIds = from + ' AND (' + match + ')';
      // Match any readable entry, even when a newer one supplies the sort value.
      const sorted = !negative(context) && context.shareSortCandidates;
      const candidates = sorted && !context.countOnly ? sorted(name, matchingIds) : matchingIds;
      if (sorted && context.seedCandidates) {
        context.seedCandidates('SELECT DISTINCT issue_id FROM (' + candidates + ') candidates', {batchIds: true});
        if (context.countOnly) return 'TRUE';
      }
      const query = '(i.id IN (' + candidates + ')) IS TRUE';
      return negative(context) ? '(' + visible + ' AND NOT (' + query + '))' : query;
    },
  });
}

addLogField('worklogAuthor', 'user', [...equal, ...empty]);
addLogField('worklogDate', 'date', numeric);
addLogField('worklogComment', 'string', ['~']);
