import {idSchema, issueKeySchema, type Action, type Actor} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import type {AccessService} from '../../core';
import {projectDirectoryPeople, guestDirectoryFilter} from '../../core/guest-access';
import {registeredPerson, selectablePerson} from '../../core/selectable-people';
import {invalid} from './errors';
import {bindQueryScope, queryFieldAt, type QueryFieldCatalog} from './fields';
import {readableFilterReferences} from './filter-references';
import {predicates, rewriteTokens} from './jql-text';
import type {Operand, QueryAst, Token} from './parser';

export function readablePeople(access: AccessService, actor: Actor, values: unknown[]) {
  const bind = (value: unknown) => '$' + values.push(value);
  const actorId = bind(actor.id) + '::uuid';
  const projects = actor.anonymous ? undefined : bindQueryScope(access.accessibleProjects(actor, 'issue.view'), bind);
  const visibility = actor.guest ? undefined : bindQueryScope(access.visibleIssues(actor), bind);
  const memberships = projectDirectoryPeople('p.id');
  const roster = !projects ? 'FALSE' :
    `(u.id=${actorId} OR EXISTS (
      SELECT FROM (${projects}) p WHERE 'project.members.view'=ANY(p.actions)
        AND u.id IN (${memberships})
    ))`;
  const seen = visibility ? `EXISTS (SELECT FROM (${visibility}) i WHERE u.id IN (i.author_id,i.assignee_id,i.creator_id))` : 'FALSE';
  const where = `${registeredPerson('u')} AND (${roster} OR ${seen})
    ${actor.guest ? ' AND ' + guestDirectoryFilter(actorId, 'u.id') : ''}`;
  return {where, actorId};
}

const peopleFunctions = new Set(['updatedby','projectsleadbyuser','spacesleadbyuser','componentsleadbyuser']);
function isLiteral(operand: Operand | undefined): operand is Operand {
  return !!operand && !operand.args && !(operand.token.kind === 'word' && operand.token.text.toUpperCase() === 'EMPTY');
}
function userTokens(ast: QueryAst, catalog: QueryFieldCatalog) {
  return predicates(ast.where).flatMap(node => {
    const userField = queryFieldAt(catalog, node.field.text, node.field.kind === 'string')?.kind === 'user';
    const operands = userField && node.operator !== 'CHANGED' ? node.values : [];
    const people = [...operands, ...(node.history?.by ?? []), ...(userField ? [node.changedFrom, node.changedTo] : [])]
      .filter(isLiteral).map(({token}) => token);
    for (const {token,args} of node.values) {
      if (args?.[0] && peopleFunctions.has(token.text.toLowerCase())) people.push(args[0]);
    }
    return people;
  }).filter(({text}) => !idSchema.safeParse(text).success);
}

async function resolveUsers(client: PoolClient, access: AccessService, actor: Actor, texts: readonly string[]) {
  const names = [...new Set(texts)];
  const users = new Map<string, string>();
  if (!names.length) return users;
  const values: unknown[] = [names];
  const {where, actorId} = readablePeople(access, actor, values);
  const {rows} = await client.query<{name: string; id: string}>(
    `SELECT name,min(id::text) AS id FROM (
      SELECT DISTINCT input.name,u.id FROM unnest($1::text[]) input(name) JOIN users u
        ON u.name=input.name OR u.email=lower(input.name)
      CROSS JOIN directory_policy p WHERE ${where}
        AND (u.name=input.name OR directory_visible_email(u,p,${actorId})=u.email)
    ) matches GROUP BY name HAVING count(*)=1`, values,
  );
  for (const {name,id} of rows) users.set(name,id);
  return users;
}

export async function convertUsers(client: PoolClient, access: AccessService, actor: Actor, catalog: QueryFieldCatalog,
  queries: readonly {query: string; ast: QueryAst}[],
) {
  const records = queries.map(({query,ast}) => ({query, tokens: userTokens(ast,catalog)}));
  const users = await resolveUsers(client, access, actor, records.flatMap(record => record.tokens.map(({text}) => text)));
  const queryStrings: string[] = [];
  const queriesWithUnknownUsers: {originalQuery: string; convertedQuery: string}[] = [];
  for (const {query,tokens} of records) {
    const converted = rewriteTokens(query, tokens.map(token => ({token,value: users.get(token.text) ?? 'unknown'})));
    if (tokens.some(token => !users.has(token.text)))
      queriesWithUnknownUsers.push({originalQuery:query, convertedQuery:converted});
    else queryStrings.push(converted);
  }
  return {queryStrings, queriesWithUnknownUsers};
}

const catalogues = {
  status: {source: 'issue_status_history_names', action: 'issue.view'},
  type: {source: 'issue_types', action: 'issue.view'},
  component: {source: 'project_components', action: 'components.view'},
  version: {source: 'release_version_names', action: 'project.view'},
} as const satisfies Record<string, {source: string; action: Action}>;
type Resource = keyof typeof catalogues | 'project' | 'issue' | 'level' | 'filter';
const knownFields = new Map<string, Resource>([
  ['project','project'], ['space','project'], ['spacejira','project'], ['parentproject','project'], ['parentspace','project'],
  ['parent','issue'], ['key','issue'], ['issue','issue'], ['issuekey','issue'], ['workitemkey','issue'],
  ['status','status'], ['type','type'], ['issuetype','type'], ['component','component'],
  ['filter','filter'], ['level','level'], ['securitylevel','level'], ['fixversion','version'], ['fixversions','version'],
  ['affectedversion','version'], ['affectedversions','version'], ['affectsversion','version'], ['affectversions','version'],
]);
const linkedFunctions = new Set(['linkedissues','linkedworkitems']);
const projectArgumentFunctions = new Set([
  'releasedversions','unreleasedversions','latestreleasedversion','earliestunreleasedversion',
]);

function referenceTokens(ast: QueryAst, catalog: QueryFieldCatalog, includeIds = false) {
  const grouped = new Map<Resource, Token[]>();
  function add(kind: Resource, token: Token) {
    if (!includeIds && idSchema.safeParse(token.text).success) return;
    const tokens = grouped.get(kind) ?? [];
    tokens.push(token);
    grouped.set(kind,tokens);
  }
  for (const predicate of predicates(ast.where)) {
    const f = queryFieldAt(catalog, predicate.field.text, predicate.field.kind === 'string');
    if (f?.quoted) continue;
    const kind = knownFields.get(predicate.field.text.toLowerCase());
    for (const {token,args} of predicate.values) {
      if (!args?.length) continue;
      const name = token.text.toLowerCase();
      if (linkedFunctions.has(name)) add('issue', args[0]!);
      if (projectArgumentFunctions.has(name)) add('project', args[0]!);
    }
    if (!kind || !['=','!=','IN','NOT IN','WAS','CHANGED'].includes(predicate.operator)) continue;
    const operands = predicate.operator === 'CHANGED' ? [] : predicate.values;
    for (const operand of [...operands, predicate.changedFrom, predicate.changedTo])
      if (isLiteral(operand)) add(kind, operand.token);
  }
  return grouped;
}

async function resolveReferences(client: PoolClient, access: AccessService, actor: Actor, resource: Resource, names: string[]) {
  const unique = [...new Set(names.map(name => name.toLowerCase()))];
  if (resource === 'filter')
    return (await readableFilterReferences(client, access, actor, unique)).map(({id,name}) => ({id,name:name.toLowerCase()}));
  const values: unknown[] = [unique];
  const bind = (value: unknown) => '$' + values.push(value);
  let sql: string;
  if (resource === 'project') {
    const scope = bindQueryScope(access.accessibleProjects(actor, 'issue.view'), bind);
    sql = `WITH visible AS MATERIALIZED (${scope})
      SELECT input.name,p.id FROM unnest($1::text[]) input(name)
      LEFT JOIN (project_keys project_key JOIN visible key_scope ON key_scope.id=project_key.project_id)
        ON project_key.key=upper(input.name)
      JOIN projects p ON p.id::text=input.name OR p.id=project_key.project_id OR
        (project_key.project_id IS NULL AND lower(p.name)=input.name)
      JOIN visible ON visible.id=p.id`;
  } else if (resource === 'issue') {
    const scope = bindQueryScope(access.visibleIssues(actor), bind);
    const keys = unique.flatMap(name => {
      const key = issueKeySchema.safeParse(name);
      if (!key.success) return [];
      const [project, number] = key.data.split('-');
      return [{name, project, number:Number(number)}];
    });
    const ids = unique.filter(name=>idSchema.safeParse(name).success);
    if (!keys.length && !ids.length) return [];
    values[0] = JSON.stringify(keys);
    const branches = [];
    if (keys.length) branches.push(`SELECT input.name,i.id
      FROM jsonb_to_recordset($1::jsonb) input(name text, project text, number int)
      JOIN project_keys p ON p.key=input.project
      LEFT JOIN issues current ON current.project_id=p.project_id AND current.number=input.number
      LEFT JOIN issue_ops_key_aliases moved ON moved.project_id=p.project_id AND moved.number=input.number
      JOIN visible i ON i.id=coalesce(current.id,moved.issue_id)`);
    if (ids.length) {
      if (!keys.length) values[0]=ids;
      const input=keys.length?bind(ids):'$1';
      branches.push(`SELECT i.id::text AS name,i.id FROM unnest(${input}::uuid[]) input(id) JOIN visible i ON i.id=input.id`);
    }
    sql = `WITH visible AS NOT MATERIALIZED (${scope}) ${branches.join(' UNION ALL ')}`;
  } else if (resource === 'level') {
    const scope = bindQueryScope(access.visibleIssues(actor), bind);
    sql = `SELECT lower(level.name) AS name,level.id FROM permission_levels level
      WHERE lower(level.name)=ANY($1::text[]) AND EXISTS (SELECT FROM (${scope}) i WHERE i.security_level_id=level.id)`;
  } else {
    const {source,action} = catalogues[resource];
    const scope = bindQueryScope(access.accessibleProjects(actor, action), bind);
    sql = `SELECT DISTINCT lower(o.name) AS name,o.id FROM ${source} o JOIN (${scope}) visible ON visible.id=o.project_id
      WHERE lower(o.name)=ANY($1::text[])`;
  }
  return (await client.query<{name: string; id: string}>(sql,values)).rows;
}

async function validateReferences(client: PoolClient, access: AccessService, actor: Actor,
  query: string, ast: QueryAst, catalog: QueryFieldCatalog, kinds: readonly Resource[],
) {
  const references = referenceTokens(ast,catalog,true);
  for (const kind of kinds) {
    const tokens = references.get(kind);
    if (!tokens?.length) continue;
    const records = await resolveReferences(client,access,actor,kind,tokens.map(({text}) => text));
    const visible = new Set(records.map(({name}) => name));
    const unknown = tokens.find(({text}) => !visible.has(text.toLowerCase()));
    if (unknown) invalid(query,unknown.offset,'unknownValue',unknown.text);
  }
}

export function validateJqlProjects(client: PoolClient, access: AccessService, actor: Actor,
  query: string, ast: QueryAst, catalog: QueryFieldCatalog,
) {
  return validateReferences(client,access,actor,query,ast,catalog,['project']);
}

export function validateGeneratedJqlReferences(client: PoolClient, access: AccessService, actor: Actor,
  query: string, ast: QueryAst, catalog: QueryFieldCatalog,
) {
  return validateReferences(client,access,actor,query,ast,catalog,['project','issue']);
}

export async function sanitizerActors(client: PoolClient, accountIds: readonly string[]) {
  const {rows} = await client.query<Actor>(
    `SELECT u.id,u.sysadmin,false AS anonymous,'' AS "sessionId",
        EXISTS(SELECT FROM policy_guests g WHERE g.user_id=u.id) AS guest,
        directory_actions(u) AS "directoryActions"
      FROM users u WHERE u.id=ANY($1::uuid[]) AND ${selectablePerson('u')} AND directory_product_allowed(u)
      UNION ALL SELECT u.id,false,true,'',false,ARRAY[]::text[] FROM users u
      WHERE u.anonymous_author AND (SELECT anonymous FROM policy_settings)`,
    [accountIds],
  );
  return new Map(rows.map(actor => [actor.anonymous ? null : actor.id,actor]));
}

export async function sanitizeQuery(client: PoolClient, access: AccessService, actor: Actor, target: Actor | undefined,
  query: string, ast: QueryAst, catalog: QueryFieldCatalog,
) {
  if (target?.id === actor.id && !actor.token?.pluginProjectIds) return query;
  const changes: {token: Token; value: string}[] = [];
  for (const [resource,tokens] of referenceTokens(ast,catalog)) {
    const names = tokens.map(({text}) => text);
    const available = await resolveReferences(client, access, actor, resource, names);
    if (!available.length) continue;
    const targetIds = new Set((target ? await resolveReferences(client, access, target, resource, names) : []).map(({id}) => id));
    for (const token of tokens) {
      const candidates = available.filter(({name}) => name === token.text.toLowerCase());
      const [resolved] = candidates;
      if (resolved && candidates.length === 1 && !targetIds.has(resolved.id)) changes.push({token,value:resolved.id});
    }
  }
  const people = userTokens(ast,catalog);
  if (people.length) {
    const texts = people.map(({text}) => text);
    const available = await resolveUsers(client, access, actor, texts);
    const known = target ? await resolveUsers(client, access, target, texts) : new Map<string, string>();
    for (const token of people) {
      const id = available.get(token.text);
      if (id && known.get(token.text) !== id) changes.push({token,value:id});
    }
  }
  const aliases = [...predicates(ast.where), ...ast.order].map(({field}) => field).filter(token =>
    queryFieldAt(catalog,token.text,token.kind === 'string')?.quoted,
  );
  if (aliases.length) {
    const options = [...catalog.values()].filter(field => field.label && field.name.startsWith('cf['));
    const scope = target && access.accessibleProjects(target,'issue.view');
    const projects = new Set(scope ? (await client.query<{id:string}>(scope.sql,scope.values)).rows.map(({id}) => id) : []);
    for (const token of aliases) {
      const matches = options.filter(field => field.label!.toLowerCase() === token.text.toLowerCase());
      if (matches.length === 1 && (!projects.size || matches[0]!.forProjects?.(projects) === undefined))
        changes.push({token,value:matches[0]!.name});
    }
  }
  return rewriteTokens(query,changes);
}
