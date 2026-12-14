import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { type Issue, type IssueHistory, type IssueOptions, type Page, type RichDocument } from '@taskcup/shared';
import { issueFixture, rejected, response } from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
const doc = (...content: unknown[]) => ({type: 'doc', version: 1, content}) as RichDocument;
const p = (...content: unknown[]) => ({type: 'paragraph', content});
const text = (value: string, marks?: unknown[]) => marks ? {type: 'text', text: value, marks} : {type: 'text', text: value};
const task = (localId: string, state: 'TODO' | 'DONE', ...content: unknown[]) => ({type: 'taskItem', attrs: {localId, state}, content});

const plan = (f: Fixture) => doc(
  {type: 'heading', attrs: {level: 2}, content: [text('Приёмка поставки №4471 на складе Подольск-Южный')]},
  {type: 'taskList', content: [
    task('seal', 'TODO', text('Проверить пломбы '), {type: 'mention', attrs: {id: f.member.id}}),
    task('gate', 'DONE', text('Открыть ворота рампы №4')),
  ]},
  {type: 'panel', attrs: {panelType: 'warning'}, content: [p(text('Хрупкий груз, '), text('не кантовать', [{type: 'strong'}]))]},
  {type: 'table', attrs: {layout: 'wide'}, content: [
    {type: 'tableRow', content: [{type: 'tableHeader', content: [p(text('Склад'))]}, {type: 'tableHeader', content: [p(text('Окно'))]}]},
    {type: 'tableRow', content: [{type: 'tableCell', attrs: {background: '#abf5d1'}, content: [p(text('Подольск-Южный'))]}, {type: 'tableCell', content: [p(text('09:00–11:00'))]}]},
  ]},
  p(text('Проверено', [{type: 'textColor', attrs: {color: '#bf2600'}}])),
);

function appendParagraph(document: RichDocument, added: string) {
  return doc(...document.content, p(text(added)));
}

async function count(f: Fixture, q: string) {
  return (await response<{count: number}>(await f.request(f.member, '/query/count?' + new URLSearchParams({q})), 200)).count;
}

async function history(f: Fixture, key: string) {
  const page = await response<Page<IssueHistory>>(await f.request(f.admin, '/issues/' + key + '/history'), 200);
  return page.items.filter((row) => row.field === 'description');
}

async function screenWorkflow(f: Fixture) {
  const options = await response<IssueOptions>(await f.request(f.member, f.options), 200);
  const [, working, done] = options.statuses;
  const {rows: [{live}]} = await f.db.pool.query('SELECT live FROM workflow_schemes WHERE project_id=$1', [f.main.id]);
  live.workflows.push({...live.workflows[0], id: randomUUID(), typeIds: [options.types.find((type) => type.isDefault)!.id], initialStatusId: working!.id,
    transitions: [{from: working!.id, to: done!.id, name: 'Принять', screenFields: ['description'], requiredFields: ['description']}]});
  await f.db.pool.query('UPDATE workflow_schemes SET live=$2 WHERE project_id=$1', [f.main.id, live]);
  return done!;
}

test('a transition screen note keeps the checklist, an empty required document is rejected like empty text', async (t) => {
  const f = await issueFixture(t);
  const done = await screenWorkflow(f);
  const first = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Приёмка', description: plan(f)}), 201);
  const note = doc(...first.descriptionDocument.content, p(text('Осмотрено при приёмке')));
  const moved = await response<Issue>(await f.request(f.member, '/issues/' + first.key, 'PATCH', {
    statusId: done.id, description: note, descriptionVersion: first.descriptionVersion,
  }), 200);
  assert.equal(moved.statusId, done.id);
  assert.deepEqual(moved.descriptionDocument, note);
  assert.equal(await count(f, 'checklist = open'), 1);

  const second = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Приёмка', description: plan(f)}), 201);
  const typed = await response<Issue>(await f.request(f.member, '/issues/' + second.key, 'PATCH', {
    statusId: done.id, description: appendParagraph(second.descriptionDocument, 'Осмотрено'), descriptionVersion: second.descriptionVersion,
  }), 200);
  assert.deepEqual(typed.descriptionDocument, doc(...plan(f).content, p(text('Осмотрено'))));

  const third = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Приёмка без описания'}), 201);
  const emptyText = await f.request(f.member, '/issues/' + third.key, 'PATCH', {statusId: done.id, description: '   ', descriptionVersion: third.descriptionVersion});
  const emptyTextBody = await emptyText.json() as {error: {code: string; message: string}};
  const blank = {type: 'paragraph'};
  for (const description of [doc(), doc(blank), doc(p(text('   '))), doc({type: 'table', content: [{type: 'tableRow', content: [{type: 'tableCell', content: [blank]}]}]})]) {
    const res = await f.request(f.member, '/issues/' + third.key, 'PATCH', {statusId: done.id, description, descriptionVersion: third.descriptionVersion});
    assert.equal(res.status, emptyText.status, JSON.stringify(description));
    assert.deepEqual(await res.json(), emptyTextBody);
  }
  assert.equal(emptyText.status, 422);
  assert.equal(emptyTextBody.error.code, 'WORKFLOW_REQUIRED_FIELD');
  const kept = await response<Issue>(await f.request(f.member, '/issues/' + third.key), 200);
  assert.equal(kept.statusId, third.statusId);
  assert.equal(kept.descriptionVersion, third.descriptionVersion);
  const accepted = await response<Issue>(await f.request(f.member, '/issues/' + third.key, 'PATCH', {
    statusId: done.id, description: doc({type: 'taskList', content: [{type: 'taskItem', attrs: {localId: 'only', state: 'TODO'}}]}),
    descriptionVersion: third.descriptionVersion,
  }), 200);
  assert.equal(accepted.statusId, done.id);
});

test('a colour-only change is visible in the description history', async (t) => {
  const f = await issueFixture(t);
  const paint = (color: string) => doc(p(text('Проверено', [{type: 'textColor', attrs: {color}}])));
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Результат', description: paint('#bf2600')}), 201);
  await response(await f.request(f.admin, '/issues/' + issue.key, 'PATCH', {description: paint('#006644'), descriptionVersion: issue.descriptionVersion}), 200);
  const [change] = await history(f, issue.key);
  assert.ok(change);
  assert.notEqual(change.before, change.after);
  assert.match(JSON.stringify(change.before), /bf2600/);
  assert.match(JSON.stringify(change.after), /006644/);
});

test('garbage descriptions, stale versions and readers are refused without touching the document', async (t) => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Приёмка поставки', description: plan(f)}), 201);
  const path = '/issues/' + issue.key;
  for (const description of [4471, {foo: 'bar'}, {type: 'doc'}, {type: 'doc', version: 1, content: null}, [], null, true])
    await rejected(await f.request(f.member, path, 'PATCH', {description, descriptionVersion: issue.descriptionVersion}), 400, 'INVALID_INPUT');
  const updated = await response<Issue>(await f.request(f.admin, path, 'PATCH', {description: appendParagraph(issue.descriptionDocument, 'Первая правка'), descriptionVersion: issue.descriptionVersion}), 200);
  await rejected(await f.request(f.member, path, 'PATCH', {description: appendParagraph(issue.descriptionDocument, 'Вторая правка'), descriptionVersion: issue.descriptionVersion}), 409, 'CONFLICT');
  const denied = await f.request(f.viewer, path, 'PATCH', {description: appendParagraph(issue.descriptionDocument, 'Читатель'), descriptionVersion: updated.descriptionVersion});
  assert.ok([403, 404].includes(denied.status), String(denied.status));
  await rejected(await f.request(f.outsider, path, 'PATCH', {description: issue.description, descriptionVersion: updated.descriptionVersion}), 404, 'NOT_FOUND');
  const read = await response<Issue>(await f.request(f.member, path), 200);
  assert.equal(read.descriptionVersion, updated.descriptionVersion);
  assert.deepEqual(read.descriptionDocument, doc(...plan(f).content, p(text('Первая правка'))));
  assert.equal(await count(f, 'checklist = open'), 1);
});

test('changing only the background is distinguishable in description history', async (t) => {
  const f = await issueFixture(t);
  const paint = (color: string) => doc(p(text('Проверено', [{type: 'backgroundColor', attrs: {color}}])));
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Комплектация', description: paint('#fff0b3')}), 201);
  await response(await f.request(f.member, '/issues/' + issue.key, 'PATCH', {
    description: paint('#b3d4ff'), descriptionVersion: issue.descriptionVersion,
  }), 200);
  const change = (await history(f, issue.key)).find(({field}) => field === 'description');
  assert.match(JSON.stringify(change?.before), /#fff0b3/);
  assert.match(JSON.stringify(change?.after), /#b3d4ff/);
});
