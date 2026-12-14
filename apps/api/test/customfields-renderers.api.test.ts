import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import type {CustomFieldDefinition, Issue, IssueHistory, Page, RichDocument} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

const config = (id: string) => '/projects/' + id + '/custom-fields';
const change = (id: string, value: unknown) => ({extensions: {customFields: {[id]: value}}});
const rich: RichDocument = {type: 'doc', version: 1, content: [
  {type: 'panel', attrs: {panelType: 'warning'}, content: [
    {type: 'paragraph', content: [{type: 'text', text: 'Упаковка повреждена', marks: [{type: 'strong'}]}]},
  ]},
]};

test('a project text field defaults to rich text, keeps JSON history, and searches indexed text projections', async (t) => {
  const f = await issueFixture(t);
  const fields = config(f.main.id);
  const field = await response<CustomFieldDefinition>(await f.request(f.admin, fields, 'POST', {name: 'Акт осмотра', kind: 'textarea'}), 201);
  assert.equal(field.renderer, 'rich');
  const subject = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Приёмка рейса', ...change(field.id, rich)}), 201);
  const issue = '/issues/' + subject.key;
  assert.deepEqual(subject.extensions?.customFields, {[field.id]: rich});
  await rejected(await f.request(f.viewer, issue, 'PATCH', change(field.id, '__Подписано__')), 403, 'FORBIDDEN');
  await rejected(await f.request(f.outsider, issue, 'PATCH', change(field.id, '__Подписано__')), 404, 'NOT_FOUND');
  await rejected(await f.request(f.member, issue, 'PATCH', change(field.id, {type: 'doc'})), 400, 'INVALID_INPUT');
  const saved = await response<Issue>(await f.request(f.member, issue, 'PATCH', change(field.id, '**Акт подписан**')), 200);
  assert.ok(saved.lostNodes?.includes('panel'));
  assert.deepEqual(saved.extensions?.customFields, {[field.id]: {type: 'doc', version: 1, content: [
    {type: 'paragraph', content: [{type: 'text', text: 'Акт подписан', marks: [{type: 'strong'}]}]},
  ]}});
  const history = await response<Page<IssueHistory>>(await f.request(f.viewer, issue + '/history'), 200);
  const entry = history.items.find(({field: key, display}) => key === 'customFields.' + field.id && display?.afterText === 'Акт подписан');
  assert.deepEqual(JSON.parse(String(entry?.before))[0].value, rich);
  const count = async (q: string) => (await response<{count: number}>(await f.request(f.viewer,
    '/query/count?' + new URLSearchParams({q})), 200)).count;
  assert.equal(await count('cf[' + field.id + '] ~ "акт подписан"'), 1);
  assert.equal(await count('cf[' + field.id + '] WAS "Упаковка повреждена"'), 1);
  const replacement = await response<Issue>(await f.request(f.member, issue, 'PATCH', change(field.id, 'Получатель уведомлён')), 200);
  assert.deepEqual(replacement.extensions?.customFields, {[field.id]: {type: 'doc', version: 1, content: [
    {type: 'paragraph', content: [{type: 'text', text: 'Получатель уведомлён'}]},
  ]}});
});

test('a renderer change and a structured write serialize on the field definition', async (t) => {
  const f = await issueFixture(t);
  const fields = config(f.main.id);
  const subject = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Контроль перед погрузкой'}), 201);
  const issue = '/issues/' + subject.key;
  for (const order of ['settings-first', 'issue-first']) {
    const field = await response<CustomFieldDefinition>(await f.request(f.admin, fields, 'POST',
      {name: 'Замечание ' + order, kind: 'textarea'}), 201);
    const settings = () => f.request(f.admin, fields + '/' + field.id, 'PATCH', {renderer: 'plain', confirmLoss: true});
    const write = () => f.request(f.member, issue, 'PATCH', change(field.id, rich));
    const requests = order === 'settings-first' ? [settings(), write()] : [write(), settings()];
    const results = await Promise.all(requests);
    const [configured, edited] = order === 'settings-first' ? results : results.reverse();
    await response(configured!, 200);
    if (edited!.status === 200) {
      const deadline = performance.now() + 10000;
      while (performance.now() < deadline && (await f.db.pool.query(
        "SELECT FROM customfield_values WHERE field_id=$1 AND jsonb_typeof(value)='object'", [field.id],
      )).rowCount) await delay(20);
    } else await rejected(edited!, 400, 'INVALID_INPUT');
    const after = await response<Issue>(await f.request(f.viewer, issue), 200);
    const values = after.extensions?.customFields as Record<string, unknown>;
    assert.equal(values?.[field.id], edited!.status === 200 ? 'Упаковка повреждена' : undefined);
  }
});

test('plain custom text remains literal and renderer changes are permission checked and explicit', async (t) => {
  const f = await issueFixture(t);
  const fields = config(f.main.id);
  const field = await response<CustomFieldDefinition>(await f.request(f.admin, fields, 'POST', {name: 'Примечание склада', kind: 'textarea'}), 201);
  const settings = fields + '/' + field.id;
  const plain = {renderer: 'plain', confirmLoss: true};
  await rejected(await f.request(f.member, settings, 'PATCH', plain), 403, 'FORBIDDEN');
  await rejected(await f.request(f.outsider, settings, 'PATCH', plain), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, fields + '/' + randomUUID(), 'PATCH', plain), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, settings, 'PATCH', {renderer: 'text'}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, settings, 'PATCH', {renderer: 'plain'}), 400, 'INVALID_INPUT');
  assert.equal((await response<CustomFieldDefinition>(await f.request(f.admin, settings, 'PATCH', plain), 200)).renderer, 'plain');
  const literal = '  **Акт осмотра**\n\n# Северный склад  ';
  const subject = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Осмотр', ...change(field.id, literal)}), 201);
  assert.deepEqual(subject.extensions?.customFields, {[field.id]: literal});
  const issue = '/issues/' + subject.key;
  await rejected(await f.request(f.member, issue, 'PATCH', change(field.id, rich)), 400, 'INVALID_INPUT');
  await response(await f.request(f.admin, settings, 'PATCH', {renderer: 'rich'}), 200);
  assert.deepEqual((await response<Issue>(await f.request(f.viewer, issue), 200)).extensions?.customFields, {[field.id]: literal});
  await response(await f.request(f.member, issue, 'PATCH', change(field.id, rich)), 200);
  await response(await f.request(f.admin, settings, 'PATCH', plain), 200);
  const deadline = performance.now() + 10000;
  while (performance.now() < deadline && (await f.db.pool.query(
    "SELECT FROM customfield_values WHERE field_id=$1 AND jsonb_typeof(value)='object'", [field.id],
  )).rowCount) await delay(20);
  assert.deepEqual((await response<Issue>(await f.request(f.viewer, issue), 200)).extensions?.customFields, {[field.id]: 'Упаковка повреждена'});
});

test('global renderer conversion enforces security in every project and preserves a rich scheme override', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const second = await f.project('DEPOT');
  const definitions = '/custom-fields';
  const {id} = await response<CustomFieldDefinition>(await f.request(f.admin, definitions, 'POST', {
    name: 'Инструкции по разгрузке', kind: 'textarea',
  }), 201);
  const configured = await response<{id: string}>(await f.request(f.admin, definitions + '/configurations', 'POST', {
    name: 'Визуальная инструкция', rules: [{fieldId: id, renderer: 'rich'}],
  }), 201);
  const scheme = await response<{id: string}>(await f.request(f.admin, definitions + '/schemes', 'POST', {
    name: 'Инструкции депо', defaultConfigurationId: configured.id, mappings: [],
  }), 201);
  await response(await f.request(f.admin, config(second.id) + '/scheme', 'PUT', {schemeId: scheme.id}), 200);
  const create = (projectId: string) => f.request(f.admin, '/projects/' + projectId + '/issues', 'POST', {
    title: 'Выгрузка длинномеров', ...change(id, rich),
  }).then(r => response<Issue>(r, 201));
  const local = await create(f.main.id);
  const overridden = await create(second.id);
  const levels = '/projects/' + second.id + '/permission-levels';
  const restricted = await response<{id: string}>(await f.request(f.admin, levels, 'POST', {
    name: 'Только для приёмки', principals: ['role:viewer'],
  }), 201);
  const convert = () => f.request(f.admin, definitions + '/' + id, 'PATCH', {renderer: 'plain', confirmLoss: true});
  await rejected(await convert(), 403, 'EDITOR_CONVERSION_FORBIDDEN');
  await response(await f.request(f.admin, levels + '/' + restricted.id, 'PATCH', {principals: ['role:viewer', 'role:admin']}), 200);
  await response(await convert(), 200);
  const deadline = performance.now() + 10000;
  while (performance.now() < deadline && !(await f.db.pool.query(
    "SELECT FROM customfield_transfers WHERE field_id=$1 AND state='completed'", [id],
  )).rowCount) await delay(20);
  assert.deepEqual((await response<Issue>(await f.request(f.admin, '/issues/' + local.key), 200)).extensions?.customFields,
    {[id]: 'Упаковка повреждена'});
  assert.deepEqual((await response<Issue>(await f.request(f.admin, '/issues/' + overridden.key), 200)).extensions?.customFields,
    {[id]: rich});
});
