import assert from 'node:assert/strict';
import test from 'node:test';
import type {CustomFieldDefinition, Issue, JqlStructure} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

const root = '/query/jql';
const docs = 'developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-jql/';

test('JQL parse keeps batch order, expression structure and actor-scoped diagnostics (' + docs + ')', async t => {
  const f = await issueFixture(t);
  const query = 'summary ~ "накладная" AND (labels IN (склад, возврат) OR assignee = currentUser()) ORDER BY updated DESC';
  const queries = [query, 'неверный запрос', 'unknownField = 42', 'assignee = "Неизвестный пользователь"'];
  const {secret} = await response<{secret: string}>(await f.request(f.viewer, '/profile/tokens', 'POST', {
    name: 'Разбор запросов склада', scopes: ['read'],
  }), 201);
  const parse = root + '/parse?validation=strict';
  const result = await response<{queries: {query: string; structure?: {where?: unknown; orderBy?: unknown}; errors?: string[]}[]}>(await fetch(f.base + parse, {
    method: 'POST', headers: {authorization: 'Bearer ' + secret, 'content-type': 'application/json'}, body: JSON.stringify({queries}),
  }), 200);
  assert.deepEqual(result.queries.map(item => item.query), queries);
  assert.deepEqual(result.queries[0]?.structure?.where, {
    operator: 'and',
    clauses: [
      {field: {name: 'summary', encodedName: 'summary'}, operator: '~', operand: {value: 'накладная', encodedValue: '"накладная"'}},
      {operator: 'or', clauses: [
        {field: {name: 'labels', encodedName: 'labels'}, operator: 'in', operand: {encodedOperand: '(склад, возврат)', values: [
          {value: 'склад', encodedValue: 'склад'}, {value: 'возврат', encodedValue: 'возврат'},
        ]}},
        {field: {name: 'assignee', encodedName: 'assignee'}, operator: '=', operand: {
          function: 'currentUser', arguments: [], encodedOperand: 'currentUser()',
        }},
      ]},
    ],
  });
  assert.deepEqual(result.queries[0]?.structure?.orderBy, {fields: [{field: {name: 'updated', encodedName: 'updated'}, direction: 'desc'}]});
  assert.ok(result.queries.slice(1).every(item => item.errors?.length === 1));
  assert.equal((await response<typeof result>(await f.request(f.viewer, root + '/parse?validation=none', 'POST', {queries: ['unknownField = 42']}), 200))
    .queries[0]?.errors, undefined);
  const history = 'status WAS NOT IN ("К выполнению") BY ("Архивариус Декораций") DURING (2026-11-17, 2026-11-21)';
  const parsed = await response<{queries: {structure:JqlStructure}[]}>(await f.request(f.viewer, root + '/parse', 'POST', {queries:[history]}), 200);
  const where = parsed.queries[0]?.structure?.where;
  assert.ok(where && 'predicates' in where);
  assert.equal(where.operator, 'was not in');
  assert.deepEqual(where.predicates?.map(({operator}) => operator).sort(), ['by','during']);
  const {queries:warned} = await response<{queries:{warnings?: string[]; errors?:string[]}[]}>(
    await f.request(f.viewer, root + '/parse?validation=warn', 'POST', {queries:['project = UNK','universe = 42']}), 200);
  assert.ok(warned[0]?.warnings?.length);
  assert.ok(warned[1]?.errors?.length);
  await rejected(await f.request(f.viewer, root + '/parse?validation=несуществующая', 'POST', {queries}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, parse, 'POST', {queries: [false]}), 400, 'INVALID_INPUT');
});

test('JQL reference and autocomplete suggestions are scoped and match within labels (' + docs + ')', async t => {
  const f = await issueFixture(t);
  const cargo = await f.project('COLD', f.outsider);
  await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Забрать накладную', labels: ['зимняя-отгрузка']}), 201);
  await response<Issue>(await f.request(f.outsider, '/projects/' + cargo.id + '/issues', 'POST', {title: 'Накладная закрытого склада', labels: ['ночная-отгрузка']}), 201);
  const reference = await response<{visibleFieldNames: {value: string; operators: string[]}[]; visibleFunctionNames: {value: string}[]; jqlReservedWords: string[]}>(
    await f.request(f.viewer, root + '/autocompletedata'), 200);
  assert.ok(reference.visibleFieldNames.some(field => field.value === 'assignee' && field.operators.includes('in')));
  assert.ok(reference.visibleFunctionNames.some(entry => entry.value === 'currentUser()'));
  assert.ok(reference.jqlReservedWords.includes('during'));
  const route = root + '/autocompletedata/suggestions?' + new URLSearchParams({fieldName: 'labels', fieldValue: 'Отгрузка'});
  const get = async (owner: typeof f.viewer) => response<{results: {value: string; displayName: string}[]}>(await f.request(owner, route), 200);
  assert.deepEqual((await get(f.viewer)).results, [{value:'зимняя-отгрузка', displayName:'зимняя-отгрузка'}]);
  assert.deepEqual((await get(f.outsider)).results, [{value:'ночная-отгрузка', displayName:'ночная-отгрузка'}]);
  const localField = await response<CustomFieldDefinition>(await f.request(f.admin, '/projects/' + f.main.id + '/custom-fields', 'POST', {
    name:'Маршрут экспедитора', kind:'text',
  }), 201);
  const hiddenField = await response<CustomFieldDefinition>(await f.request(f.outsider, '/projects/' + cargo.id + '/custom-fields', 'POST', {
    name:'Маршрут ночного экспедитора', kind:'text',
  }), 201);
  const scoped = async (projectIds: string[]) => response<typeof reference>(await f.request(f.viewer, root + '/autocompletedata', 'POST', {
    includeCollapsedFields:true, projectIds,
  }), 200);
  const local = await scoped([f.main.id,cargo.id]);
  assert.ok(local.visibleFieldNames.some(field => field.value === 'cf[' + localField.id + ']'));
  assert.ok(local.visibleFieldNames.some(field => field.value === '"Маршрут экспедитора"'));
  assert.ok(!JSON.stringify(local).includes(hiddenField.id));
  assert.ok(!(await scoped([cargo.id])).visibleFieldNames.some(field => field.value.startsWith('cf[')));
  const by = await response<{results: {value: string; displayName: string}[]}>(await f.request(f.viewer,
    root + '/autocompletedata/suggestions?' + new URLSearchParams({fieldName:'status',predicateName:'BY',predicateValue:'карандашей'})), 200);
  assert.deepEqual(by.results, [{value:f.member.id,displayName:'Ведущий Карандашей'}]);
  await rejected(await f.request(f.viewer, root + '/autocompletedata/suggestions?fieldName=labels&maxResults=-400'), 400, 'INVALID_INPUT');
});

test('JQL sanitize replaces unreadable names only for an administrator and preserves their scope (' + docs + ')', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const privateProject = await f.project('COLD', f.admin);
  const outsideProject = await f.project('DEPOT', f.outsider);
  const privateField = await response<CustomFieldDefinition>(await f.request(f.admin, '/projects/' + privateProject.id + '/custom-fields', 'POST', {
    name:'Допуск склада', kind:'text',
  }), 201);
  const q = (key: string) => "project = 'Платформа доставки " + key + "'";
  const body = {queries: [
    {query: q('COLD'), accountId: f.viewer.id},
    {query: q('SHIP'), accountId: f.viewer.id},
    {query: q('DEPOT'), accountId: f.viewer.id},
    {query: q('ABSENT'), accountId: f.viewer.id},
    {query: 'неверный запрос'},
    {query: '"Допуск склада" ~ "ночной" ORDER BY "Допуск склада"', accountId: f.viewer.id},
  ]};
  const route = root + '/sanitize';
  await rejected(await f.request(f.viewer, route, 'POST', body), 403, 'FORBIDDEN');
  const result = await response<{queries: {initialQuery: string; sanitizedQuery?: string; accountId?: string; errors?: {errorMessages: string[]}}[]}>(
    await f.request(f.admin, route, 'POST', body), 200);
  assert.equal(result.queries[0]?.sanitizedQuery, 'project = ' + privateProject.id);
  assert.equal(result.queries[1]?.sanitizedQuery, q('SHIP'));
  assert.equal(result.queries[2]?.sanitizedQuery, q('DEPOT'));
  assert.equal(result.queries[3]?.sanitizedQuery, q('ABSENT'));
  assert.ok(!JSON.stringify(result).includes(outsideProject.id));
  assert.ok(result.queries[4]?.errors?.errorMessages.length);
  assert.equal(result.queries[5]?.sanitizedQuery, 'cf[' + privateField.id + '] ~ "ночной" ORDER BY cf[' + privateField.id + ']');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')", [privateProject.id,f.viewer.id]);
  const accessible = await response<typeof result>(await f.request(f.admin, route, 'POST', body), 200);
  assert.equal(accessible.queries[0]?.sanitizedQuery, q('COLD'));
  assert.equal(accessible.queries[5]?.sanitizedQuery, body.queries[5]?.query);
  await rejected(await f.request(f.admin, route, 'POST', {queries: [{accountId: 'не UUID', query: q('COLD')}]}), 400, 'INVALID_INPUT');
  const spec = await response<{paths: Record<string, Record<string, {requestBody: object; 'x-token-scopes': string[]; responses: Record<string, object>}>>}>(
    await fetch(f.base + '/openapi.json'), 200);
  assert.ok(spec.paths[route]?.post?.requestBody);
  assert.deepEqual(spec.paths[route]?.post?.['x-token-scopes'], ['system:admin']);
  assert.ok(spec.paths[route]?.post?.responses['200']);
  assert.ok(spec.paths[root + '/parse']?.post?.['x-token-scopes'].includes('read'));
});

test('JQL user identifier conversion resolves visible people and treats hidden and unknown users alike (' + docs + ')', async t => {
  const f = await issueFixture(t);
  const queries = ['reporter = "Ведущий Карандашей" AND summary ~ "Ведущий Карандашей"',
    'reporter IN ("Оператор Гобеленов", "Невидимый пользователь")', 'reporter = ' + f.viewer.id];
  const result = await response<{queryStrings: string[]; queriesWithUnknownUsers: {originalQuery: string; convertedQuery: string}[]}>(
    await f.request(f.viewer, root + '/pdcleaner', 'POST', {queryStrings: queries}), 200);
  assert.deepEqual(result.queryStrings, ['reporter = ' + f.member.id + ' AND summary ~ "Ведущий Карандашей"', queries[2]]);
  assert.deepEqual(result.queriesWithUnknownUsers, [{originalQuery: queries[1], convertedQuery: 'reporter IN (unknown, unknown)'}]);
  assert.ok(!JSON.stringify(result).includes(f.outsider.id));
  await rejected(await f.request(f.viewer, root + '/pdcleaner', 'POST', {queryStrings: ['assignee IN'] }), 400, 'TQL_INVALID');
});
