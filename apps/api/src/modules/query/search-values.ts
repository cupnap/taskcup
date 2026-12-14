import type {Action, Actor} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {projectRoleHoldersSql} from '../../core';
import {projectDirectoryPeople} from '../../core/guest-access';
import {constantNameMatches} from '../../core/issue-constant-text';
import {registeredPerson, selectablePerson} from '../../core/selectable-people';
import type {ValueCheck} from './compiler';
import {resolveCatalogueLookup, type CatalogueLookups} from './compiler-constants';
import {queryCreatorSql} from './creator';
import {invalid} from './errors';
import {bindQueryScope, type QueryProjectScope, type QueryScope, type QueryValueRule} from './fields';

const issuePeopleRules = new Map<string, QueryValueRule>([
  ['assignee', {person: {active: false, visible: (issues, id) => `SELECT FROM (${issues}) i WHERE i.assignee_id=${id}`}}],
  ['reporter', {person: {active: false, visible: (issues, id) => `SELECT FROM (${issues}) i WHERE i.author_id=${id}`}}],
  ['creator', {person: {active: false, visible: (issues, id) => `SELECT FROM (${issues}) i WHERE ${queryCreatorSql()}=${id}`}}],
]);

export async function checkValues(client: PoolClient, projectScope: QueryProjectScope, checks: ValueCheck[], q: string,
  actor: Actor, issueScope: QueryScope, lookups?: CatalogueLookups,
) {
  // Options can be valid before the first issue has been put in that state.
  const tables = new Map([
    ['status', 'issue_statuses'],
    ['type', 'issue_types'],
    ['priority', 'project_issue_priorities'],
  ]);
  if (!checks.length) return;
  const resolved = [...(lookups?.values() ?? [])];
  const resolvedLabels = new Map<string, Set<string>>();
  for (const {field, labels, project} of resolved) if (project === undefined) {
    const known = resolvedLabels.get(field) ?? new Set<string>();
    labels.forEach(label => known.add(label));
    resolvedLabels.set(field, known);
  }
  const values: unknown[] = [];
  const bind = (value: unknown) => '$' + values.push(value);
  const groups = new Map<string | QueryValueRule, ValueCheck[]>();
  for (const check of checks) {
    if (!check.rule && resolvedLabels.get(check.field)?.has(check.token.text)) continue;
    const group = check.rule ?? check.field;
    const known = groups.get(group);
    if (known) known.push(check);
    else groups.set(group, [check]);
  }
  const scopes = new Map<string, string>();
  const catalogs: string[] = [];
  function readableProjects(action: Action, needsActions?: boolean) {
    const key = action + (needsActions ? ':actions' : '');
    const found = scopes.get(key);
    if (found) return found;
    const name = 'allowed_' + scopes.size;
    scopes.set(key, name);
    const scope = projectScope(action);
    const sql = bindQueryScope({sql: (!needsActions && scope.idsSql) || scope.sql, values: scope.values}, bind);
    catalogs.push(name + ' AS NOT MATERIALIZED (' + sql + ')');
    return name;
  }
  let sameVisible = false;
  const visible = () => {
    if (!sameVisible) {
      catalogs.push('value_visible AS NOT MATERIALIZED (' + bindQueryScope(issueScope, bind) + ')');
      sameVisible = true;
    }
    return 'value_visible';
  };
  function personScope(lookup: (visibleIssues: string, personId: string) => string, allowed: string) {
    const shownOnIssue = () => {
      return lookup('SELECT * FROM ' + visible(), 'u.id');
    };
    if (actor.anonymous) return shownOnIssue();
    const roster = actor.guest ? projectDirectoryPeople('p.id') : projectRoleHoldersSql('p.id');
    const directory = `SELECT FROM ${allowed} p
      WHERE 'project.members.view'=ANY(p.actions) AND u.id IN (${roster})`;
    return actor.guest ? directory : directory + ' UNION ALL ' + shownOnIssue();
  }
  const batches = [...groups.values()];
  const selects = batches.map((batch, index) => {
    const {field, rule: customRule} = batch[0]!;
    const rule = customRule ?? issuePeopleRules.get(field);
    const action = rule?.action ?? 'issue.view';
    const needsActions = rule && 'person' in rule && !actor.anonymous;
    const extra = rule && 'matches' in rule ? rule.additionalProjectActions : undefined;
    const allowed = extra?.length
      ? '(' + ([action,...extra] satisfies Action[]).map(required => 'SELECT id FROM '+readableProjects(required)).join(' INTERSECT ') + ')'
      : readableProjects(action, needsActions);
    const param = bind(batch.map(({ token }) => token.text)) + '::text[]';
    const type = field === 'type';
    const from = tables.get(field) + ' o' + (type ? ' JOIN issue_type_catalogue tc ON tc.id=o.catalogue_id' : '');
    const nameMatches = type || field === 'status' || field === 'priority'
      ? constantNameMatches(type ? 'type' : field === 'status' ? 'status' : 'priority', 'o', 'n', type ? 'tc' : 'o') : 'o.name=n';
    const matches = rule && 'person' in rule
      ? `SELECT FROM users u WHERE ${rule.person.active ? selectablePerson('u') : registeredPerson('u')}
         AND (u.name=n OR u.id::text=lower(n)) AND EXISTS (${personScope(rule.person.visible, allowed)})`
      : rule ? rule.matches('n', allowed, visible)
        : `SELECT 1 FROM ${from} WHERE (${nameMatches}
           OR o.id::text=lower(n) ${field === 'type' ? 'OR o.catalogue_id::text=lower(n)' : ''})
           AND EXISTS (SELECT 1 FROM ${allowed} p WHERE p.id=o.project_id)`;
    return `SELECT ${index} AS batch,n AS name,NULL::uuid[] AS ids,false AS enabled
      FROM unnest(${param}) n WHERE NOT EXISTS (${matches})`;
  });
  for (const [index, lookup] of resolved.entries()) {
    const ids = resolveCatalogueLookup(lookup, bind, () => 'SELECT id FROM ' + readableProjects('issue.view'));
    selects.push(`SELECT ${batches.length + index} AS batch,label AS name,ids,enabled FROM (${ids}) resolved`);
  }
  const sql = 'WITH ' + catalogs.join(',') + ' ' + selects.join(' UNION ALL ');
  const { rows } = await client.query<{batch: number; name: string; ids: string[] | null; enabled: boolean}>(sql, values);
  const missing = new Set<ValueCheck>();
  for (const {batch, name, ids, enabled} of rows) {
    if (ids) {
      const lookup = resolved[batch - batches.length]!;
      lookup.ids.push(...ids);
      if (lookup.project === undefined && (!ids.length || !enabled)) for (const check of checks) {
        if (!check.rule && check.field === lookup.field && check.token.text === name) missing.add(check);
      }
    } else for (const check of batches[batch]!) if (check.token.text === name) missing.add(check);
  }
  const failed = checks.find(check => missing.has(check));
  if (failed) invalid(q, failed.token.offset, 'unknownValue', failed.token.text);
}
