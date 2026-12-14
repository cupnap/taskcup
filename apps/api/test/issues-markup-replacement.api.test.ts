import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue, IssueComment, IssueHistory, Page, RichDocument} from '@taskcup/shared';
import {randomDocuments} from '../../../packages/shared/test/random-documents';
import {issueFixture, rejected, response} from './issues-fixture';

const original: RichDocument = {type: 'doc', version: 1, content: [
  {type: 'panel', attrs: {panelType: 'warning'}, content: [
    {type: 'paragraph', content: [{type: 'text', text: 'Хрупкий груз', marks: [{type: 'backgroundColor', attrs: {color: '#fff0b3'}}]}]},
  ]},
  {type: 'taskList', content: [{type: 'taskItem', attrs: {localId: 'seal', state: 'TODO'}, content: [{type: 'text', text: 'Проверить пломбы'}]}]},
]};

test('a string PATCH replaces even an identical Markdown projection, warns about lost nodes, and retains restorable JSON history', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Приёмка груза', description: original}), 201);
  const path = '/issues/' + issue.key;
  const replace = {description: issue.description, descriptionVersion: issue.descriptionVersion};
  const edited = await response<Issue>(await f.request(f.member, path, 'PATCH', replace), 200);
  assert.equal(edited.descriptionVersion, issue.descriptionVersion + 1);
  assert.ok(edited.lostNodes?.includes('panel'));
  assert.notDeepEqual(edited.descriptionDocument, original);
  const {items} = await response<Page<IssueHistory>>(await f.request(f.viewer, path + '/history'), 200);
  const entry = items.find(({field}) => field === 'description');
  assert.deepEqual(entry?.before, original);
  assert.deepEqual(entry?.after, edited.descriptionDocument);
  await rejected(await f.request(f.member, path, 'PATCH', replace), 409, 'CONFLICT');
  await rejected(await f.request(f.member, path, 'PATCH', {description: 17, descriptionVersion: edited.descriptionVersion}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.outsider, path, 'PATCH', replace), 404, 'NOT_FOUND');
  const restored = await response<Issue>(await f.request(f.member, path, 'PATCH', {description: entry?.before, descriptionVersion: edited.descriptionVersion}), 200);
  assert.deepEqual(restored.descriptionDocument, original);
  assert.equal((await response<{count: number}>(await f.request(f.viewer, '/query/count?q=checklist%20%3D%20open'), 200)).count, 1);
});

test('wiki string PATCH keeps text after an inline code closer and reports losses; stale comment writes conflict', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Разгрузка кабеля'}), 201);
  const path = '/issues/' + issue.key + '/comments';
  const comment = await response<IssueComment>(await f.request(f.member, path, 'POST', {body: original}), 201);
  const edit = {body: '{code:sql}\nSELECT 42{code}\n\nСогласовано на складе', version: comment.version};
  const saved = await response<IssueComment>(await f.request(f.member, path + '/' + comment.id, 'PATCH', edit), 200);
  assert.deepEqual(saved.bodyDocument.content, [
    {type: 'codeBlock', attrs: {language: 'sql'}, content: [{type: 'text', text: 'SELECT 42'}]},
    {type: 'paragraph', content: [{type: 'text', text: 'Согласовано на складе'}]},
  ]);
  assert.ok(saved.lostNodes?.includes('panel'));
  await rejected(await f.request(f.member, path + '/' + comment.id, 'PATCH', edit), 409, 'CONFLICT');
  const {items} = await response<Page<IssueHistory>>(await f.request(f.viewer, '/issues/' + issue.key + '/history'), 200);
  const entry = items.find(({field}) => field === 'commentBody.' + comment.id);
  assert.deepEqual(entry?.before, original);
  assert.deepEqual(entry?.after, saved.bodyDocument);
});

test('fields configured as plain store Markdown-looking text literally and keep it literal when rich is restored', async t => {
  const f = await issueFixture(t);
  const settings = '/projects/' + f.main.id + '/editor-settings';
  const plain = {renderers: {description: 'plain', comment: 'plain'}};
  await rejected(await f.request(f.member, settings, 'PATCH', {...plain, confirmLoss: true}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, settings, 'PATCH', plain), 400, 'INVALID_INPUT');
  await response(await f.request(f.admin, settings, 'PATCH', {...plain, confirmLoss: true}), 200);
  const literal = '**Пломбы**\n\n# Склад';
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Приёмка', description: literal}), 201);
  const comment = await response<IssueComment>(await f.request(f.member, '/issues/' + issue.key + '/comments', 'POST', {body: literal}), 201);
  const literalDocument = {type: 'doc', version: 1, content: [
    {type: 'paragraph', content: [{type: 'text', text: '**Пломбы**'}]},
    {type: 'paragraph'},
    {type: 'paragraph', content: [{type: 'text', text: '# Склад'}]},
  ]};
  assert.equal(issue.description, literal);
  assert.equal(comment.body, literal);
  assert.deepEqual(issue.descriptionDocument, literalDocument);
  assert.deepEqual(comment.bodyDocument, literalDocument);
  await response(await f.request(f.admin, settings, 'PATCH', {renderers: {description: 'rich', comment: 'rich'}}), 200);
  const read = await response<Issue>(await f.request(f.viewer, '/issues/' + issue.key), 200);
  assert.deepEqual(read.descriptionDocument, literalDocument);
});

test('random rich JSON documents round-trip through PATCH, PostgreSQL, and GET', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Сверка документов'}), 201);
  const path = '/issues/' + issue.key;
  const { rows: [attachment] } = await f.db.pool.query<{id: string}>(
    "INSERT INTO issue_attachments(id,issue_id,author_id,name,content_type,size,preview) VALUES (gen_random_uuid(),$1,$2,'акт.png','image/png',10,true) RETURNING id",
    [issue.id, f.member.id],
  );
  const seed = Math.floor(Math.random() * 2 ** 32);
  t.diagnostic('Random document seed: ' + seed);
  const next = randomDocuments(seed, {mention: f.member.id, media: attachment!.id});
  let version = issue.descriptionVersion;
  for (let index = 0; index < 30; index++) {
    const description = next();
    const result = await response<Issue>(await f.request(f.member, path, 'PATCH', {description, descriptionVersion: version}), 200);
    assert.deepEqual(result.descriptionDocument, description, 'PATCH document ' + index);
    assert.equal(result.lostNodes, undefined);
    const stored = await response<Issue>(await f.request(f.viewer, path), 200);
    assert.deepEqual(stored.descriptionDocument, description, 'GET document ' + index);
    version = result.descriptionVersion;
  }
});
