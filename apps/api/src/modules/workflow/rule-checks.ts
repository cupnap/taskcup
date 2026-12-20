import {
  documentToText, idSchema, richDocumentSchema, workflowRuleFields,
  type Actor, type Issue, type IssuePatch, type IssueTransition, type WorkflowEdge, type WorkflowPrincipal, type WorkflowValidator,
} from '@taskcup/shared';
import {AccessService, ApiError} from '../../core';
import {checkTransactionRegex, prefetchTransactionRegex, type RegexInput, type RegexResult} from '../../core/safe-regex';
import {actorTimeZoneSql} from '../../core/site-settings';
import type {IssueConnection} from '../issues';
import type {HeldFields} from '../customfields';
import {closedFieldsError} from './closed-rules';
import {safeRegexStructure} from '../../core/regex-structure';
import {proposedWorkflowValue, proposesField, readWorkflowRuleValues, sameWorkflowValue} from './rule-values';

type Current = Omit<Issue, 'actions' | 'descriptionDocument'>;
// The issue columns that conditions on availability read; field values are read separately.
export type WorkflowSubject = Pick<Issue, 'id' | 'projectId' | 'statusId' | 'typeId' | 'authorId' | 'assigneeId'>;
type GuardContext = {
  issue: Current;
  destination: IssueTransition;
  actor: Actor;
  fields: IssuePatch | undefined;
  client: IssueConnection;
};
type TransitionGuard = {
  available?(context: Omit<GuardContext, 'fields' | 'issue'> & {issue: WorkflowSubject}): boolean | Promise<boolean>;
  validate?(context: GuardContext): void | Promise<void>;
};

const transitionGuards = new WeakMap<AccessService, Map<string, TransitionGuard>>();

// Registered per application, so an approval guard can participate in both
// interactive and service-initiated transitions without a second write path.
export function registerWorkflowTransitionGuard(access: AccessService, name: string, guard: TransitionGuard) {
  let guards = transitionGuards.get(access);
  if (!guards) {
    guards = new Map();
    transitionGuards.set(access, guards);
  }
  if (guards.has(name)) throw new Error('Workflow transition guard is already registered');
  guards.set(name, guard);
  return () => {
    if (guards.get(name) === guard) guards.delete(name);
  };
}

export const workflowTransitionGuards = (access: AccessService) => transitionGuards.get(access)?.values() ?? [];

const regexTooComplex = 'The workflow regular expression uses backreferences or unsafe quantifiers';
const regexTimedOut = 'The workflow regular expression exceeded its evaluation time limit';

export function validateWorkflowPatterns(client: IssueConnection, edges: readonly WorkflowEdge[]) {
  const patterns = [...new Set(edges.flatMap(edge => (edge.validators ?? [])
    .flatMap(rule => rule.kind === 'regex' ? [rule.pattern] : [])))];
  if (patterns.some(pattern => !safeRegexStructure(pattern)))
    throw new ApiError(400, 'WORKFLOW_UNSAFE_REGEX', regexTooComplex);
  const results = checkTransactionRegex(client, patterns.map(pattern => ['', pattern]));
  if (results.includes('timeout')) throw new ApiError(400, 'WORKFLOW_REGEX_TIMEOUT', regexTimedOut);
  if (results.includes('invalid')) throw new ApiError(400, 'INVALID_INPUT', 'Invalid workflow regular expression');
}

function scope(issue: WorkflowSubject) {
  const {projectId, id: issueId, authorId, assigneeId} = issue;
  return {projectId, issueId, authorId, assigneeId};
}

export function matchWorkflowPrincipals(
  access: AccessService, actor: Actor, issue: WorkflowSubject, principals: readonly WorkflowPrincipal[], client: IssueConnection,
) {
  return access.workflowPrincipalMatches(actor, scope(issue), principals, client);
}

async function wasInStatus(client: IssueConnection, issue: WorkflowSubject, statusId: string, mostRecent?: boolean) {
  if (mostRecent) {
    const {rows: [last]} = await client.query<{old_value: unknown}>(
      "SELECT old_value FROM issue_history WHERE issue_id=$1 AND field='statusId' ORDER BY created_at DESC,id DESC LIMIT 1",
      [issue.id],
    );
    return last?.old_value === statusId;
  }
  return !!(await client.query(
    "SELECT 1 FROM issue_history WHERE issue_id=$1 AND field='statusId' AND old_value=to_jsonb($2::text) LIMIT 1",
    [issue.id, statusId],
  )).rowCount;
}

async function childrenMatch(
  client: IssueConnection, issue: WorkflowSubject, actor: Actor, access: AccessService,
  selection: {statuses?: string[]; subtasks: boolean; lock: boolean},
) {
  // Use the same visibility as the child list. A hidden child cannot affect the
  // visible result. On writes, lock the relevant rows before testing their state.
  const visible = access.visibleIssues(actor, true);
  const parent = '$' + (visible.values.length + 1);
  const subtasks = '$' + (visible.values.length + 2);
  const statuses = '$' + (visible.values.length + 3);
  const {rowCount} = await client.query(
    `WITH children AS MATERIALIZED (
       SELECT i.status_id FROM issues i JOIN issue_types t ON t.id=i.type_id
       WHERE i.parent_id=${parent} AND i.deleted_at IS NULL AND (NOT ${subtasks} OR t.subtask)
         AND i.id IN (SELECT readable.id FROM (${visible.sql}) readable
           WHERE readable.project_id=i.project_id AND readable.parent_id=${parent})
       ORDER BY i.id ${selection.lock ? 'FOR SHARE OF i' : ''}
     )
     SELECT 1 FROM children c JOIN issue_statuses s ON s.id=c.status_id
     WHERE CASE WHEN ${statuses}::uuid[] IS NULL THEN s.category<>'done' ELSE NOT (s.id=ANY(${statuses}::uuid[])) END LIMIT 1`,
    [...visible.values, issue.id, selection.subtasks, selection.statuses ?? null],
  );
  return !rowCount;
}

export async function workflowConditionsAllow(
  edge: WorkflowEdge, issue: WorkflowSubject, actor: Actor, access: AccessService, client: IssueConnection,
  values: ReadonlyMap<string, unknown>, {lock, includeHidden, refused}: {lock: boolean; includeHidden: boolean; refused?: (field: string) => void},
) {
  const conditions = edge.conditions ?? [];
  if (!includeHidden && conditions.some(rule => rule.kind === 'hidden')) return false;
  const applicable = conditions.filter(rule => rule.kind !== 'hidden');
  const any = edge.conditionMode === 'any' && applicable.length > 0;
  const failed: string[] = [];
  for (const rule of applicable) {
    let matches = false;
    switch (rule.kind) {
      case 'principal':
        matches = await matchWorkflowPrincipals(access, actor, issue, [rule.principal], client);
        break;
      case 'field-value':
        matches = values.has(rule.field) && sameWorkflowValue(values.get(rule.field), rule.value) !== !!rule.negate;
        break;
      case 'previous-status':
        matches = await wasInStatus(client, issue, rule.statusId, rule.mostRecent);
        break;
      case 'subtasks-in-status':
        matches = await childrenMatch(client, issue, actor, access, {statuses: rule.statusIds, subtasks: true, lock});
        break;
    }
    if (!matches && rule.kind === 'field-value') failed.push(rule.field);
    if (matches !== any) continue;
    if (!any) failed.forEach(field => refused?.(field));
    return any;
  }
  if (any) failed.forEach(field => refused?.(field));
  return !any;
}

function dateValue(value: unknown) {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\d(?:T|$)/.test(value) ? Date.parse(value) : NaN;
}

async function comparableDates(
  client: IssueConnection, actor: Actor, left: unknown, right: unknown, today: boolean,
) {
  const dateOnly = (value: unknown) => typeof value === 'string' && value.length === 10;
  const dates = [left, right].map(dateValue);
  if (!today && (!dateOnly(left) && !dateOnly(right) || dateOnly(left) && dateOnly(right))) return dates;
  const timestamps = [left, right].map((value, index) =>
    Number.isFinite(dates[index]) && !dateOnly(value) ? new Date(dates[index]!).toISOString() : null);
  const {rows: [local]} = await client.query<{left: string | null; right: string | null}>(`
    SELECT to_char($2::timestamptz AT TIME ZONE zone,'YYYY-MM-DD') AS "left",
      to_char((CASE WHEN $4 THEN transaction_timestamp() ELSE $3::timestamptz END)
        AT TIME ZONE zone,'YYYY-MM-DD') AS "right"
    FROM (SELECT ${actorTimeZoneSql('time_zone')} AS zone FROM users WHERE id=$1) preference`,
    [actor.id, ...timestamps, today]);
  return [local?.left ? dateValue(local.left) : dates[0]!, local?.right ? dateValue(local.right) : dates[1]!];
}

function comparison(left: number, operator: string, right: number) {
  switch (operator) {
    case 'before': return left < right;
    case 'on-or-before': return left <= right;
    case 'equal': return left === right;
    case 'on-or-after': return left >= right;
    case 'after': return left > right;
    default: return false;
  }
}

function textValue(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  const document = richDocumentSchema.safeParse(value);
  return document.success ? documentToText(document.data) : undefined;
}

type RegexRule = Extract<WorkflowValidator, {kind: 'regex'}>;

export async function prefetchWorkflowRegex(
  rules: readonly RegexRule[], issue: Current, actor: Actor, fields: IssuePatch, access: AccessService, client: IssueConnection,
) {
  const safe = rules.filter(rule => safeRegexStructure(rule.pattern));
  if (!safe.length) return;
  const values = await readWorkflowRuleValues(client, issue, safe.map(rule => rule.field), actor, access);
  const inputs = safe.flatMap(rule => {
    const text = textValue(proposedWorkflowValue(values, fields, rule.field));
    return text === undefined ? [] : [[text, rule.pattern] satisfies RegexInput];
  });
  await prefetchTransactionRegex(client, inputs);
}

export async function validateWorkflowRules(
  edge: WorkflowEdge, issue: Current, actor: Actor, fields: IssuePatch | undefined, access: AccessService, client: IssueConnection,
  held: HeldFields,
) {
  const validators = edge.validators ?? [];
  // Whether a rule that came with a copy is about this field is not for the person who fills it to say.
  const unconfirmed = [...edge.requiredFields ?? [], ...validators.flatMap(workflowRuleFields)].flatMap(id => held.get(id) ?? []).filter(field => field.unconfirmed);
  if (unconfirmed.length) throw await closedFieldsError(access, client, actor, issue.projectId, 422, unconfirmed);
  if (!validators.length) return;
  const values = await readWorkflowRuleValues(client, issue, validators.flatMap(workflowRuleFields), actor, access);
  const value = (field: string) => proposedWorkflowValue(values, fields, field);
  const refusal = async (rule: WorkflowValidator, code: string, message: string) => {
    const waiting = workflowRuleFields(rule).flatMap(field => proposesField(fields, field) ? [] : held.get(field) ?? []);
    return waiting.length ? closedFieldsError(access, client, actor, issue.projectId, 422, waiting)
      : new ApiError(422, code, message, 'field' in rule ? {field: rule.field} : undefined);
  };
  let regexResults: Map<number, RegexResult> | undefined;
  async function regexChecks() {
    const unsafe = validators.find(rule => rule.kind === 'regex' && !safeRegexStructure(rule.pattern));
    if (unsafe) throw await refusal(unsafe, 'WORKFLOW_UNSAFE_REGEX', regexTooComplex);
    const checks = validators.flatMap((rule, index) => {
      if (rule.kind !== 'regex') return [];
      const text = textValue(value(rule.field));
      return text === undefined ? [] : [{index, input: [text, rule.pattern] satisfies RegexInput}];
    });
    const results = checkTransactionRegex(client, checks.map(({input}) => input));
    return new Map(checks.map(({index}, position) => [index, results[position]!]));
  }
  for (const [index, rule] of validators.entries()) {
    let valid = false;
    switch (rule.kind) {
      case 'regex': {
        const result = (regexResults ??= await regexChecks()).get(index);
        if (result === 'invalid') throw await refusal(rule, 'WORKFLOW_UNSAFE_REGEX', 'Invalid workflow regular expression');
        if (result === 'timeout') throw await refusal(rule, 'WORKFLOW_REGEX_TIMEOUT', regexTimedOut);
        valid = result === true;
        break;
      }
      case 'date-compare': {
        const target = rule.target;
        const right = target.kind === 'field' ? value(target.field) : target.kind === 'date' ? target.value : null;
        const [first, second] = await comparableDates(client, actor, value(rule.field), right, target.kind === 'today');
        valid = comparison(first!, rule.operator, second!);
        break;
      }
      case 'user-permission': {
        const candidate = idSchema.safeParse(value(rule.field));
        if (!candidate.success) break;
        const {rows: [person]} = await client.query<{id: string; sysadmin: boolean}>(
          'SELECT id,sysadmin FROM users WHERE id=$1 AND active AND directory_product_allowed(users)', [candidate.data],
        );
        valid = !!person && await access.can({...person, sessionId: ''}, rule.action,
          {projectId: issue.projectId, issueId: issue.id}, client);
        break;
      }
      case 'field-changed':
        valid = values.has(rule.field) && !sameWorkflowValue(values.get(rule.field), value(rule.field));
        break;
      case 'previous-status':
        valid = await wasInStatus(client, issue, rule.statusId, rule.mostRecent);
        break;
      case 'children-done':
        valid = await childrenMatch(client, issue, actor, access, {subtasks: false, lock: true});
        break;
    }
    if (!valid) throw await refusal(rule, 'WORKFLOW_VALIDATION_FAILED', 'A workflow validator rejected the transition');
  }
}
