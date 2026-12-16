import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkDocument, documentLimits, documentPalette, type Issue } from '@taskcup/shared';
import { issueFixture, response } from './issues-fixture';

type Schema = Record<string, any>;

function validator(spec: Schema) {
  const resolve = (schema: Schema): Schema => {
    if (!schema.$ref) return schema;
    const name = /^#\/components\/schemas\/(.+)$/.exec(schema.$ref)?.[1];
    const target = name && spec.components.schemas[name];
    assert.ok(target, 'dangling reference ' + schema.$ref);
    return target;
  };
  const errors = (raw: Schema, value: unknown, path: string): string[] => {
    const schema = resolve(raw);
    if (schema.anyOf) return schema.anyOf.some((option: Schema) => !errors(option, value, path).length) ? [] : [path + ': no anyOf branch'];
    if (schema.oneOf) {
      const matched = schema.oneOf.filter((option: Schema) => !errors(option, value, path).length).length;
      return matched === 1 ? [] : [path + ': ' + matched + ' oneOf branches'];
    }
    const out: string[] = [];
    if ('const' in schema && value !== schema.const) out.push(path + ': not ' + schema.const);
    if (schema.enum && !schema.enum.includes(value)) out.push(path + ': not in enum');
    const kind = Array.isArray(value) ? 'array' : value === null ? 'null' : Number.isInteger(value) ? 'integer' : typeof value;
    const types = [schema.type].flat().filter(Boolean);
    if (types.length && !types.includes(kind) && !(kind === 'integer' && types.includes('number'))) return [path + ': expected ' + types + ' got ' + kind];
    if (typeof value === 'string') {
      if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) out.push(path + ': pattern');
      if (schema.maxLength !== undefined && value.length > schema.maxLength) out.push(path + ': too long');
      if (schema.minLength !== undefined && value.length < schema.minLength) out.push(path + ': too short');
    }
    if (typeof value === 'number') {
      if (schema.minimum !== undefined && value < schema.minimum) out.push(path + ': below minimum');
      if (schema.maximum !== undefined && value > schema.maximum) out.push(path + ': above maximum');
    }
    if (Array.isArray(value)) {
      if (schema.minItems !== undefined && value.length < schema.minItems) out.push(path + ': too few items');
      if (schema.maxItems !== undefined && value.length > schema.maxItems) out.push(path + ': too many items');
      if (schema.items) value.forEach((item, index) => out.push(...errors(schema.items, item, path + '/' + index)));
    }
    if (kind === 'object') {
      const record = value as Record<string, unknown>;
      for (const key of schema.required ?? []) if (!(key in record)) out.push(path + ': missing ' + key);
      for (const [key, item] of Object.entries(record)) {
        const property = schema.properties?.[key];
        if (property) out.push(...errors(property, item, path + '/' + key));
        else if (schema.additionalProperties === false) out.push(path + ': unexpected ' + key);
        else if (typeof schema.additionalProperties === 'object') out.push(...errors(schema.additionalProperties, item, path + '/' + key));
      }
    }
    return out;
  };
  return (schema: Schema, value: unknown) => errors(schema, value, '#');
}

const person = '6f1c2a4e-91b7-4d3e-8a55-0c2f7d9e1b34';
const file = '0b8f6c1d-2e3a-4f5b-9c7d-8e9f0a1b2c3d';
const txt = (text: string, marks?: unknown[]) => marks ? {type: 'text', text, marks} : {type: 'text', text};
const p = (...content: unknown[]) => ({type: 'paragraph', content});
const everything = {type: 'doc', version: 1, content: [
  {type: 'heading', attrs: {level: 2}, content: [txt('План приёмки')]},
  p(txt('Жирный', [{type: 'strong'}]), txt(' ссылка', [{type: 'link', attrs: {href: 'https://example.test/(акт)', title: 'Акт'}}]),
    txt(' цвет', [{type: 'textColor', attrs: {color: '#bf2600'}}, {type: 'backgroundColor', attrs: {color: '#fff0b3'}}]),
    txt('2', [{type: 'subsup', attrs: {type: 'sup'}}]), {type: 'hardBreak'}, {type: 'mention', attrs: {id: person}},
    {type: 'emoji', attrs: {shortName: ':rocket:', text: '🚀'}}, {type: 'date', attrs: {timestamp: '1764288000000'}},
    {type: 'status', attrs: {text: 'В работе', color: 'blue'}}, {type: 'mediaInline', attrs: {type: 'file', id: file}}),
  {type: 'bulletList', content: [{type: 'listItem', content: [p(txt('Пункт')), {type: 'orderedList', attrs: {order: 3}, content: [{type: 'listItem', content: [p(txt('Вложенный'))]}]}]}]},
  {type: 'taskList', content: [
    {type: 'taskItem', attrs: {localId: 'seal', state: 'DONE'}, content: [txt('Пломбы')]},
    {type: 'taskList', content: [{type: 'taskItem', attrs: {localId: 'photo', state: 'TODO'}}]},
  ]},
  {type: 'blockquote', content: [p(txt('Цитата'))]},
  {type: 'codeBlock', attrs: {language: 'sql'}, content: [txt('SELECT 1;')]},
  {type: 'rule'},
  {type: 'panel', attrs: {panelType: 'warning'}, content: [p(txt('Хрупкое'))]},
  {type: 'expand', attrs: {title: 'Подробности'}, content: [p(txt('Скрыто'))]},
  {type: 'table', attrs: {layout: 'wide'}, content: [{type: 'tableRow', content: [
    {type: 'tableHeader', attrs: {background: '#b3d4ff', colwidth: [120]}, content: [p(txt('Зона'))]},
    {type: 'tableCell', attrs: {colspan: 2}, content: [{type: 'expand', content: [p(txt('В ячейке'))]}]},
  ]}]},
  {type: 'mediaSingle', attrs: {layout: 'center', width: 62.5}, content: [{type: 'media', attrs: {type: 'file', id: file, alt: 'Схема', width: 800, height: 600}}]},
]};

test('OpenAPI describes rich documents as JSON Schema and the checklist toggle response as an issue', async t => {
  const f = await issueFixture(t);
  const spec = await response<Schema>(await fetch(f.base + '/openapi.json'), 200);
  const validate = validator(spec);
  const document = spec.components.schemas.RichDocument;
  assert.ok(document, 'RichDocument component');
  assert.equal(document.properties.type.const, 'doc');
  assert.equal(document.properties.version.const, 1);
  assert.ok(checkDocument(everything).ok);
  assert.deepEqual(validate({$ref: '#/components/schemas/RichDocument'}, everything), []);

  const body = (path: string, method: string) => spec.paths[path][method].requestBody.content['application/json'].schema;
  const rich = (schema: Schema) => schema.anyOf?.find((option: Schema) => option.$ref);
  const comment = body('/issues/{issueKey}/comments/{commentId}', 'patch').properties.body;
  assert.equal(rich(comment)?.$ref, '#/components/schemas/RichDocument');
  assert.equal(comment.anyOf.find((option: Schema) => option.type === 'string')?.maxLength, documentLimits.maxText);
  assert.equal(rich(body('/issues/{issueKey}/comments', 'post').properties.body)?.$ref, '#/components/schemas/RichDocument');
  assert.equal(rich(body('/projects/{projectId}/issues', 'post').properties.description)?.$ref, '#/components/schemas/RichDocument');
  assert.equal(rich(body('/issues/{issueKey}', 'patch').properties.description)?.$ref, '#/components/schemas/RichDocument');

  for (const [name, invalid] of [
    ['unknown node', {type: 'doc', version: 1, content: [{type: 'iframe', attrs: {src: 'https://evil.example'}}]}],
    ['null content', {type: 'doc', version: 1, content: null}],
    ['wrong version', {type: 'doc', version: 2, content: []}],
    ['inline at the top', {type: 'doc', version: 1, content: [txt('текст')]}],
    ['unknown mark', {type: 'doc', version: 1, content: [p(txt('x', [{type: 'blink'}]))]}],
    ['bad colour', {type: 'doc', version: 1, content: [p(txt('x', [{type: 'textColor', attrs: {color: '#123456'}}]))]}],
    ['bad panel', {type: 'doc', version: 1, content: [{type: 'panel', attrs: {panelType: 'danger'}, content: [p(txt('x'))]}]}],
    ['heading level 7', {type: 'doc', version: 1, content: [{type: 'heading', attrs: {level: 7}}]}],
    ['table in a quote', {type: 'doc', version: 1, content: [{type: 'blockquote', content: [{type: 'table', content: []}]}]}],
    ['mention without id', {type: 'doc', version: 1, content: [p({type: 'mention', attrs: {}})]}],
  ] as const) {
    assert.notDeepEqual(validate({$ref: '#/components/schemas/RichDocument'}, invalid), [], name);
    assert.equal(checkDocument(invalid).ok, false, name);
  }

  const descriptionPatch = body('/issues/{issueKey}', 'patch').properties;
  assert.match(descriptionPatch.description.description, /string replaces the entire field/);
  assert.match(descriptionPatch.description.description, /RichDocument for a structured edit/);
  assert.match(descriptionPatch.descriptionVersion.description, /409 CONFLICT/);
  assert.match(comment.description, /string replaces the entire comment/);
  for (const path of ['/issues/{issueKey}', '/issues/{issueKey}/comments/{commentId}']) {
    const warning = spec.paths[path].patch.responses['200'].content['application/json'].schema.properties.lostNodes;
    assert.equal(warning.type, 'array');
    assert.equal(warning.items.type, 'string');
  }

  const toggle = spec.paths['/issues/{issueKey}/checklist/{localId}'].put.responses['200'].content['application/json'].schema;
  assert.equal(toggle.type, 'object');
  assert.equal(toggle.properties.descriptionDocument.$ref, '#/components/schemas/RichDocument');
  assert.ok(toggle.required.includes('descriptionVersion'));
  const withoutFiles = (node: Schema): Schema => node.content ? {...node, content: node.content
    .filter((child: Schema) => child.type !== 'mediaInline' && child.type !== 'mediaSingle').map(withoutFiles)} : node;
  const stored = JSON.parse(JSON.stringify(withoutFiles(everything)).replaceAll(person, f.member.id));
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Приёмка фуры', description: stored}), 201);
  const toggled = await response<Issue>(await f.request(f.member, '/issues/' + issue.key + '/checklist/photo', 'PUT', {state: 'DONE'}), 200);
  assert.deepEqual(validate(toggle, toggled), []);
  assert.deepEqual(validate(toggle, await response<Issue>(await f.request(f.viewer, '/issues/' + issue.key), 200)), []);

  const serialized = JSON.stringify(spec);
  for (const [, name] of serialized.matchAll(/"#\/components\/schemas\/([^"]+)"/g)) assert.ok(spec.components.schemas[name!], name);
});

test('REST v3 request limits and live responses conform to the versioned OpenAPI contract', async t => {
  const f = await issueFixture(t);
  const spec = await response<Schema>(await fetch(f.base + '/openapi.json'),200);
  const validate = validator(spec);
  const root = '/rest/api/3';
  const created = await response<{id:string;key:string}>(await f.request(f.member,f.list,'POST',{
    title:'Контроль партии',description:{type:'doc',version:1,content:[p(txt('Документы в порядке',[{type:'strong'}]))]},
  }),201);
  const data = await response(await f.request(f.viewer,'/..' + root + '/issue/' + created.key),200);
  const issue = spec.paths[root + '/issue/{issueIdOrKey}'].get;
  assert.deepEqual(issue.servers,[{url:'/'}]);
  const schema = (operation: Schema, code = 200) => operation.responses[code].content['application/json'].schema;
  assert.deepEqual(validate(schema(issue),data),[]);

  for (const [endpoint,field,capacity] of [['bulk','issueUpdates',50],['bulkfetch','issueIdsOrKeys',100]] as const) {
    const operation = spec.paths[root + '/issue/' + endpoint].post;
    assert.equal(operation.requestBody.content['application/json'].schema.properties[field].maxItems,capacity);
  }
  const bulk = spec.paths[root + '/issue/bulkfetch'].post;
  const batch = await response(await f.request(f.viewer,'/..' + root + '/issue/bulkfetch','POST',{
    issueIdsOrKeys:[created.key,'MISS-1'],
  }),200);
  assert.deepEqual(validate(schema(bulk),batch),[]);
  const board = spec.paths['/rest/agile/1.0/board'].get;
  assert.deepEqual(board.servers,[{url:'/'}]);
  const boards = await response(await f.request(f.viewer,'/../rest/agile/1.0/board'),200);
  assert.deepEqual(validate(schema(board),boards),[]);
});

test('native descriptions, comments and text fields retain the palette while Jira REST returns ADF', async t => {
  const f = await issueFixture(t);
  const spec = await response<Schema>(await fetch(f.base + '/openapi.json'), 200);
  const validate = validator(spec);
  const status = {type: 'status', attrs: {text: 'Подтверждено', color: 'green'}};
  const adf = {type: 'doc', version: 1, content: [
    {type: 'panel', attrs: {panelType: 'success'}, content: [p(status)]},
  ]};
  const description = {type: 'doc', version: 1, content: [
    {type: 'panel', attrs: {panelType: 'success', palette: documentPalette},
      content: [p({...status, attrs: {...status.attrs, palette: documentPalette}})]},
  ]};
  assert.deepEqual(validate({$ref: '#/components/schemas/RichDocument'}, description), []);
  assert.deepEqual(validate({$ref: '#/components/schemas/AdfDocument'}, adf), []);
  assert.notDeepEqual(validate({$ref: '#/components/schemas/AdfDocument'}, description), []);

  const fieldPath = '/projects/' + f.main.id + '/custom-fields';
  const createField = async (name: string) =>
    (await response<{id: string}>(await f.request(f.admin, fieldPath, 'POST', {name, kind: 'textarea'}), 201)).id;
  const instruction = await createField('Инструкция по осмотру');
  const original = await createField('Прежняя отметка');
  const customFields = {[instruction]: description, [original]: adf};
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Сверка отправления', description, extensions: {customFields},
  }), 201);
  assert.deepEqual(issue.extensions?.customFields, customFields);
  assert.deepEqual(issue.descriptionDocument, description);
  const native = '/issues/' + issue.key + '/comments';
  await response(await f.request(f.admin, native, 'POST', {body: description}), 201);
  const rest = '/../rest/api/3/issue/' + issue.key;
  const legacyIssue = await response<{fields: Record<string, unknown>}>(await f.request(f.admin, rest), 200);
  assert.deepEqual(legacyIssue.fields.description, adf);
  assert.deepEqual(legacyIssue.fields['customfield_' + instruction], adf);
  assert.deepEqual(legacyIssue.fields['customfield_' + original], adf);
  const comments = await response<{comments: Array<{body: unknown}>}>(await f.request(f.admin, rest + '/comment'), 200);
  assert.deepEqual(comments.comments.map(({body}) => body), [adf]);
});
