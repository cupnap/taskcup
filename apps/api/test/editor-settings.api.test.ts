import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import type { EditorSettings, Issue, IssueComment, IssueHistory, Page } from '@taskcup/shared';
import { rejected, response } from './issues-fixture';
import { assertAuditShape, editorFixture } from './editor-fixture';

const rich: EditorSettings = {renderers: {description: 'rich', comment: 'rich'}};

test('every project reader sees the default visual renderer for descriptions and comments', async t => {
  const f = await editorFixture(t);
  for (const person of [f.admin, f.member, f.viewer])
    assert.deepEqual(await response<EditorSettings>(await f.request(person, f.settings), 200), rich);
  await rejected(await f.request(f.outsider, f.settings), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, '/projects/' + randomUUID() + '/editor-settings'), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, '/projects/склад/editor-settings'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, f.settings + '?verbose=1'), 400, 'INVALID_INPUT');
});

test('a project administrator switches renderers per field, readers receive a live event and other projects keep defaults', async t => {
  const f = await editorFixture(t);
  const card = await f.listen(f.viewer);
  assert.deepEqual(card.reply, {ok: true});
  const outside = await f.listen(f.outsider);
  assert.ok('error' in outside.reply && outside.reply.error.code === 'NOT_FOUND');

  const changed = card.next('editor.settings.changed');
  const plainComments = await response<EditorSettings>(
    await f.request(f.admin, f.settings, 'PATCH', {renderers: {comment: 'plain'}, confirmLoss: true}), 200,
  );
  assert.deepEqual(plainComments, {renderers: {description: 'rich', comment: 'plain'}});
  assert.deepEqual((await changed).payload, {projectId: f.main.id, fields: ['comment'], actorId: f.admin.id});

  const replaced = card.next('editor.settings.changed');
  assert.deepEqual(await response<EditorSettings>(
    await f.request(f.admin, f.settings, 'PUT', {renderers: {description: 'plain'}, confirmLoss: true}), 200,
  ), {renderers: {description: 'plain', comment: 'plain'}});
  assert.deepEqual((await replaced).payload, {projectId: f.main.id, fields: ['description'], actorId: f.admin.id});
  assert.deepEqual(await response<EditorSettings>(await f.request(f.viewer, f.settings), 200),
    {renderers: {description: 'plain', comment: 'plain'}});
  assert.deepEqual(await response<EditorSettings>(
    await f.request(f.admin, f.settings, 'PATCH', {renderers: {description: 'rich', comment: 'rich'}}), 200,
  ), rich);

  const docs = await f.project('DOCS');
  assert.deepEqual(await response<EditorSettings>(await f.request(f.admin, '/projects/' + docs.id + '/editor-settings'), 200), rich);
  assert.deepEqual(outside.events, []);
});

test('only project administrators change renderers and garbage never reaches storage', async t => {
  const f = await editorFixture(t);
  const body = {renderers: {description: 'plain'}, confirmLoss: true};
  for (const method of ['PATCH', 'PUT']) {
    await rejected(await f.request(f.member, f.settings, method, body), 403, 'FORBIDDEN');
    await rejected(await f.request(f.viewer, f.settings, method, body), 403, 'FORBIDDEN');
    await rejected(await f.request(f.outsider, f.settings, method, body), 404, 'NOT_FOUND');
  }
  for (const garbage of [
    {}, {renderers: {}}, {renderers: {description: 'wiki'}}, {renderers: {summary: 'plain'}},
    {renderers: {description: 'plain'}, projectId: f.main.id}, {renderers: {description: 'plain\u0000'}},
    {renderers: {comment: '\ud800'}}, {renderers: 'plain'}, {renderers: null}, [], 'rich',
  ]) await rejected(await f.request(f.admin, f.settings, 'PATCH', garbage), 400, 'INVALID_INPUT');
  await rejected(await f.raw(f.admin, f.settings, 'PATCH', '{"renderers":'), 400, 'INVALID_INPUT');
  assert.deepEqual(await response<EditorSettings>(await f.request(f.admin, f.settings), 200), rich);
  assert.equal((await f.db.pool.query('SELECT 1 FROM editor_settings')).rowCount, 0);
});

test('renderer changes are audited with allowlisted fields and API tokens need the project admin scope', async t => {
  const f = await editorFixture(t);
  const reader = await f.token(f.admin, ['read']);
  const writer = await f.token(f.admin, ['write']);
  const manager = await f.token(f.admin, ['project:admin']);
  assert.deepEqual(await response<EditorSettings>(await reader(f.settings), 200), rich);
  await rejected(await reader(f.settings, 'PATCH', {renderers: {comment: 'plain'}, confirmLoss: true}), 403, 'FORBIDDEN');
  await rejected(await writer(f.settings, 'PATCH', {renderers: {comment: 'plain'}, confirmLoss: true}), 403, 'FORBIDDEN');
  await response(await manager(f.settings, 'PATCH', {renderers: {comment: 'plain'}, confirmLoss: true}), 200);
  await response(await f.request(f.admin, f.settings, 'PUT', {renderers: {description: 'plain'}, confirmLoss: true}), 200);
  await response(await f.request(f.viewer, f.settings), 200);

  const {items} = await f.audit();
  assert.deepEqual(items.map(entry => [entry.via, entry.details.method, entry.details.route, entry.objectId, entry.projectId]), [
    ['session', 'PUT', '/projects/:projectId/editor-settings', f.main.id, f.main.id],
    ['token', 'PATCH', '/projects/:projectId/editor-settings', f.main.id, f.main.id],
  ]);
  for (const entry of items) {
    assertAuditShape(entry);
    assert.equal(entry.actorId, f.admin.id);
  }
});

test('an archived project keeps its renderers readable and rejects changes', async t => {
  const f = await editorFixture(t);
  await response(await f.request(f.admin, f.settings, 'PATCH', {renderers: {description: 'plain'}, confirmLoss: true}), 200);
  await response(await f.request(f.admin, '/projects/' + f.main.id, 'PATCH', {archived: true}), 200);
  await rejected(await f.request(f.admin, f.settings, 'PATCH', {renderers: {description: 'rich'}}), 409, 'PROJECT_ARCHIVED');
  assert.deepEqual(await response<EditorSettings>(await f.request(f.viewer, f.settings), 200),
    {renderers: {description: 'plain', comment: 'rich'}});
});

test('confirmed renderer change converts descriptions and comments durably, preserving history and intervening edits', async t => {
  const f = await editorFixture(t);
  const renderers = {description: 'plain', comment: 'plain'};
  await rejected(await f.request(f.admin, f.settings, 'PATCH', {renderers}), 400, 'INVALID_INPUT');
  const document = {type: 'doc', version: 1, content: [{type: 'taskList', content: [
    {type: 'taskItem', attrs: {localId: 'ramp4', state: 'DONE'}, content: [{type: 'text', text: 'Принято'}]},
  ]}]};
  const create = (title: string) => f.request(f.admin, f.list, 'POST', {title, description: document}).then(r => response<Issue>(r, 201));
  const keep = await create('Сверка приёмки');
  const edit = await create('Контроль температуры');
  const comments = '/issues/' + keep.key + '/comments';
  const comment = await response<IssueComment>(await f.request(f.admin, comments, 'POST', {body: '**Сверено с накладной**'}), 201);
  const mention = await response<IssueComment>(await f.request(f.admin, comments, 'POST', {body: {
    type: 'doc', version: 1, content: [{type: 'paragraph', content: [{type: 'mention', attrs: {id: f.member.id}}]}],
  }}), 201);
  const barrier = await f.db.pool.connect();
  try {
    await barrier.query("SELECT pg_advisory_lock(hashtext('editor.transfers'))");
    await response(await f.request(f.admin, f.settings, 'PATCH', {renderers, confirmLoss: true}), 200);
    await rejected(await f.request(f.admin, f.settings, 'PATCH', {renderers: {description: 'rich'}}), 409, 'EDITOR_CONVERSION_PENDING');
    await response(await f.request(f.member, '/issues/' + edit.key, 'PATCH', {description: '**новая запись**', descriptionVersion: edit.descriptionVersion}), 200);
    await response(await f.request(f.admin, comments, 'POST', {body: '**буквальный текст**'}), 201);
    await rejected(await f.request(f.member, '/issues/' + keep.key, 'PATCH', {description: document, descriptionVersion: keep.descriptionVersion}), 400, 'INVALID_INPUT');
  } finally {
    await barrier.query('SELECT pg_advisory_unlock_all()');
    barrier.release();
  }
  const deadline = performance.now() + 10000;
  while (performance.now() < deadline) {
    if (!(await f.db.pool.query("SELECT FROM editor_transfers WHERE project_id=$1 AND state<>'completed'", [f.main.id])).rowCount) break;
    await setTimeout(20);
  }
  assert.equal((await f.db.pool.query("SELECT FROM editor_transfers WHERE project_id=$1 AND state='completed'", [f.main.id])).rowCount, 1);
  const saved = await response<Issue>(await f.request(f.member, '/issues/' + keep.key), 200);
  assert.equal(saved.description, '☑ Принято');
  assert.equal(saved.descriptionVersion, keep.descriptionVersion + 1);
  assert.equal((await f.db.pool.query('SELECT FROM issue_checklist_items WHERE issue_id=$1', [keep.id])).rowCount, 0);
  assert.equal((await response<Issue>(await f.request(f.member, '/issues/' + edit.key), 200)).description, '**новая запись**');
  const notes = await response<Page<IssueComment>>(await f.request(f.member, comments), 200);
  assert.equal(notes.items.find(n => n.id === comment.id)?.body, 'Сверено с накладной');
  assert.ok(notes.items.some(n => n.body === '**буквальный текст**' && n.version === 1));
  assert.equal(notes.items.find(n => n.id === mention.id)?.body, '@…');
  const history = await response<Page<IssueHistory>>(await f.request(f.admin, '/issues/' + keep.key + '/history'), 200);
  assert.ok(history.items.some(entry => entry.field === 'description' && entry.after === '☑ Принято'));
  assert.equal((await f.db.pool.query("SELECT FROM outbox_events WHERE type='editor.settings.changed' AND payload->>'projectId'=$1", [f.main.id])).rowCount, 1);
  await response(await f.request(f.admin, f.settings, 'PATCH', {renderers: {description: 'rich', comment: 'rich'}}), 200);
});

test('changing a renderer waits for an in-flight field write and evaluates the committed value', async t => {
  const f = await editorFixture(t);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Отгрузка на рампе №4'}), 201);
  const barrier = await f.db.pool.connect();
  const operations: Promise<Response>[] = [];
  const waitForLock = async (statement: string) => {
    const deadline = performance.now() + 3000;
    while (performance.now() < deadline) {
      const result = await f.db.pool.query(
        `SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE $1`,
        [statement],
      );
      if (result.rowCount) return;
      await setTimeout(15);
    }
    assert.fail('Expected a transaction waiting on ' + statement);
  };
  try {
    await barrier.query('BEGIN');
    await barrier.query('LOCK issue_history IN SHARE MODE');
    const write = f.request(f.member, '/issues/' + issue.key, 'PATCH', {
      description: '**Склад закроется в 18:00**', descriptionVersion: issue.descriptionVersion,
    });
    operations.push(write);
    await waitForLock('%INSERT INTO issue_history%');
    const change = f.request(f.admin, '/projects/' + f.main.id.toUpperCase() + '/editor-settings', 'PATCH', {
      renderers: {description: 'plain'}, confirmLoss: true,
    });
    operations.push(change);
    await waitForLock('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))');
    await barrier.query('COMMIT');
    await response(await write, 200);
    await response(await change, 200);
  } finally {
    await barrier.query('ROLLBACK');
    barrier.release();
    await Promise.allSettled(operations);
  }
  assert.deepEqual(await response<EditorSettings>(await f.request(f.viewer, f.settings), 200), {renderers: {description: 'plain', comment: 'rich'}});
});

test('restricted issue visibility produces the same renderer decision before and after a hidden value is added', async t => {
  const f = await editorFixture(t);
  const restricted = '/projects/' + f.main.id + '/permission-levels';
  const level = await response<{id: string}>(await f.request(f.admin, restricted, 'POST', {
    name: 'Закрытые акты', principals: ['role:viewer'],
  }), 201);
  const plain = {renderers: {description: 'plain'}, confirmLoss: true};
  const empty = await response<{error: {code: string}}>(await f.request(f.admin, f.settings, 'PATCH', plain), 403);
  assert.equal(empty.error.code, 'EDITOR_CONVERSION_FORBIDDEN');

  const hidden = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Закрытый акт приёмки', description: '**Сведения об инспекции**',
  }), 201);
  await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1', [hidden.id, level.id]);
  await rejected(await f.request(f.admin, '/issues/' + hidden.key), 404, 'NOT_FOUND');
  assert.deepEqual(await response(await f.request(f.admin, f.settings, 'PATCH', plain), 403), empty);
  assert.deepEqual(await response<EditorSettings>(await f.request(f.viewer, f.settings), 200), rich);
  await response(await f.request(f.admin, restricted + '/' + level.id, 'PATCH', {principals: ['role:viewer', 'role:admin']}), 200);
  await response(await f.request(f.admin, '/issues/' + hidden.key), 200);
  await response(await f.request(f.admin, f.settings, 'PATCH', plain), 200);
});

test('A pending comment renderer conversion conceals other comment audiences and preserves new rich comments',async t=>{
  const f=await editorFixture(t);
  const {rows:[group]}=await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES('Перевозчики') RETURNING id");
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)',[group!.id,f.member.id]);
  const issue=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Согласовать формат накладной'}),201);
  const comments='/issues/'+issue.key+'/comments';
  const plain={renderers:{comment:'plain'},confirmLoss:true};
  const visual={renderers:{comment:'rich'}};
  await response(await f.request(f.admin,f.settings,'PATCH',plain),200);
  const before=await response(await f.request(f.admin,f.settings,'PATCH',visual),200);
  const barrier=await f.db.pool.connect();
  let newComment:IssueComment,hiddenComment:IssueComment;
  try {
    await barrier.query("SELECT pg_advisory_lock(hashtext('editor.transfers'))");
    hiddenComment=await response<IssueComment>(await f.request(f.member,comments,'POST',{
      body:'**График перевозчиков**',visibility:{type:'group',id:group!.id},
    }),201);
    await rejected(await f.request(f.admin,comments+'/'+hiddenComment.id),404,'NOT_FOUND');
    await response(await f.request(f.admin,f.settings,'PATCH',plain),200);
    assert.deepEqual(await response(await f.request(f.admin,f.settings,'PATCH',visual),200),before);
    newComment=await response<IssueComment>(await f.request(f.admin,comments,'POST',{body:'**Новая накладная**'}),201);
  } finally {
    await barrier.query('SELECT pg_advisory_unlock_all()');
    barrier.release();
  }
  const deadline=performance.now()+10_000;
  while (performance.now()<deadline && (await f.db.pool.query("SELECT FROM editor_transfers WHERE state<>'completed'")).rowCount)
    await setTimeout(20);
  assert.equal((await f.db.pool.query("SELECT FROM editor_transfers WHERE state<>'completed'")).rowCount,0);
  const converted=await response<IssueComment>(await f.request(f.member,comments+'/'+hiddenComment!.id),200);
  assert.equal(converted.body,'График перевозчиков');
  const persisted=await response<IssueComment>(await f.request(f.admin,comments+'/'+newComment!.id),200);
  assert.equal(persisted.body,newComment!.body);
  assert.equal(persisted.version,newComment!.version);
});


test('a retired level retained for history cannot block renderer conversion after shared scheme permissions change', async t => {
  const f = await editorFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const levels = '/projects/' + f.main.id + '/permission-levels';
  await response(await f.request(f.admin, levels, 'POST', {name: 'Старые акты', principals: ['role:admin']}), 201);
  const path = '/admin/issue-security-schemes';
  const level = {id: randomUUID(), name: 'Контроль актов', principals: ['role:viewer']};
  const data = {name: 'Проверка актов', description: '', levels: [level], defaultLevelId: null};
  const scheme = await response<{id: string; version: number}>(await f.request(f.admin, path, 'POST', data), 201);
  await response(await f.request(f.admin, levels + '/scheme', 'PUT', {schemeId: scheme.id}), 200);
  const plain = {renderers: {description: 'plain'}, confirmLoss: true};
  await rejected(await f.request(f.admin, f.settings, 'PATCH', plain), 403, 'EDITOR_CONVERSION_FORBIDDEN');
  await response(await f.request(f.admin, path + '/' + scheme.id, 'PUT', {
    ...data, version: scheme.version, levels: [{...level, principals: ['role:admin']}],
  }), 200);
  assert.ok((await f.db.pool.query('SELECT FROM permission_levels WHERE project_id=$1 AND retiring', [f.main.id])).rowCount);
  assert.deepEqual(await response<EditorSettings>(await f.request(f.admin, f.settings, 'PATCH', plain), 200),
    {renderers: {description: 'plain', comment: 'rich'}});
});
