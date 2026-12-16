import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { documentLimits, type Issue, type IssueComment, type IssueHistory, type Page, type RichDocument } from '@taskcup/shared';
import { issueFixture, rejected, response } from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
const doc = (...content: unknown[]) => ({type: 'doc', version: 1, content});
const p = (...content: unknown[]) => ({type: 'paragraph', content});
const text = (value: string, marks?: unknown[]) => marks ? {type: 'text', text: value, marks} : {type: 'text', text: value};
const mention = (id: string) => ({type: 'mention', attrs: {id}});
const task = (localId: string, state: 'TODO' | 'DONE', ...content: unknown[]) => ({type: 'taskItem', attrs: {localId, state}, content});
const media = (id: string) => ({type: 'mediaSingle', attrs: {layout: 'center'}, content: [{type: 'media', attrs: {type: 'file', id}}]});

async function attachment(f: Fixture, issueId: string, name = 'накладная-№7.png') {
  const id = randomUUID();
  await f.db.pool.query(
    "INSERT INTO issue_attachments(id,issue_id,author_id,name,content_type,size,preview) VALUES($1,$2,$3,$4,'image/png',10,true)",
    [id, issueId, f.admin.id, name],
  );
  return id;
}

const plan = (f: Fixture) => doc(
  {type: 'heading', attrs: {level: 2}, content: [text('План разгрузки')]},
  p(text('Согласовать с '), mention(f.member.id), text(' — '), text('срочно', [{type: 'strong'}]), text(' до обеда.')),
  {type: 'taskList', content: [task('t1', 'TODO', text('Проверить пломбы '), mention(f.member.id)), task('t2', 'DONE', text('Открыть ворота'))]},
  {type: 'table', content: [
    {type: 'tableRow', content: [{type: 'tableHeader', content: [p(text('Склад'))]}, {type: 'tableHeader', content: [p(text('Окно'))]}]},
    {type: 'tableRow', content: [{type: 'tableCell', content: [p(text('Подольск-Южный'))]}, {type: 'tableCell', content: [p(text('09:00–11:00'))]}]},
  ]},
  {type: 'panel', attrs: {panelType: 'warning'}, content: [p(text('Хрупкий груз'))]},
);

test('rich descriptions are stored as documents, projected to Markdown and searched as plain text', async (t) => {
  const f = await issueFixture(t);
  const created = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Разгрузка фуры', description: plan(f)}), 201);
  assert.deepEqual(created.descriptionDocument, plan(f));
  assert.match(created.description, /^## План разгрузки\n\nСогласовать с @\[[\da-f-]{36}\] — \*\*срочно\*\* до обеда\./);
  assert.match(created.description, /- \[ \] Проверить пломбы @\[/);
  assert.deepEqual(created.mentions, [{id: f.member.id, name: 'Ведущий Карандашей'}]);
  const read = await response<Issue>(await f.request(f.viewer, '/issues/' + created.key), 200);
  assert.deepEqual(read.descriptionDocument, created.descriptionDocument);
  const {rows: [stored]} = await f.db.pool.query<{description: string}>('SELECT description FROM issues WHERE id=$1', [created.id]);
  assert.equal(stored!.description, [
    'План разгрузки', 'Согласовать с @Ведущий Карандашей — срочно до обеда.', '☐ Проверить пломбы @Ведущий Карандашей', '☑ Открыть ворота',
    'Склад | Окно', 'Подольск-Южный | 09:00–11:00', 'Хрупкий груз',
  ].join('\n'));
  const search = await response<{items: {key: string; highlight: string | null}[]}>(
    await f.request(f.viewer, '/query/search?' + new URLSearchParams({q: 'text ~ "Подольск"'})), 200);
  assert.equal(search.items[0]?.key, created.key);
  assert.doesNotMatch(search.items[0]!.highlight!, /\*\*|@\[|---|^\|/m);
  const {rows: events} = await f.db.pool.query<{ids: string[]}>(
    "SELECT payload->'mentionIds' AS ids FROM outbox_events WHERE type='issue.created' AND payload->>'issueId'=$1", [created.id]);
  assert.deepEqual(events, [{ids: [f.member.id]}]);
});

test('legacy Markdown stays verbatim and is read lazily as a document', async (t) => {
  const f = await issueFixture(t);
  const markdown = '# Возврат\n\nПозвать @[' + f.member.id + '] и **проверить** `накладную`.\n\n- раз\n- два\n\n<script>alert(1)</script>';
  const created = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Возврат партии', description: markdown}), 201);
  assert.equal(created.description, markdown);
  assert.deepEqual(created.descriptionDocument, doc(
    {type: 'heading', attrs: {level: 1}, content: [text('Возврат')]},
    p(text('Позвать '), mention(f.member.id), text(' и '), text('проверить', [{type: 'strong'}]), text(' '), text('накладную', [{type: 'code'}]), text('.')),
    {type: 'bulletList', content: [{type: 'listItem', content: [p(text('раз'))]}, {type: 'listItem', content: [p(text('два'))]}]},
    p(text('<script>alert(1)</script>')),
  ));
  const {rows: [stored]} = await f.db.pool.query('SELECT description,description_doc FROM issues WHERE id=$1', [created.id]);
  assert.deepEqual(stored, {description: markdown, description_doc: null});
});

test('document edits keep version checks, history and mention events; unavailable people and foreign files are rejected', async (t) => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Пересорт на складе', description: 'Было **так**'}), 201);
  const other = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Соседняя задача'}), 201);
  const path = '/issues/' + issue.key;
  const own = await attachment(f, issue.id);
  const foreign = await attachment(f, other.id);
  const next = doc(p(text('Стало: '), mention(f.viewer.id)), media(own));
  const patch = (description: unknown, descriptionVersion = issue.descriptionVersion) =>
    f.request(f.admin, path, 'PATCH', {description, descriptionVersion});
  for (const hidden of [f.outsider.id, randomUUID()]) {
    const {error} = await response<{error: {code: string; message: string}}>(await patch(doc(p(mention(hidden)))), 400);
    assert.deepEqual(error, {code: 'INVALID_INPUT', message: 'Упомянутый пользователь недоступен для этой задачи.'});
  }
  await rejected(await patch(doc(media(foreign))), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, f.list, 'POST', {title: 'С картинкой', description: doc(media(own))}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, path, 'PATCH', {description: next, descriptionVersion: issue.descriptionVersion}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.outsider, path, 'PATCH', {description: next, descriptionVersion: issue.descriptionVersion}), 404, 'NOT_FOUND');
  const updated = await response<Issue>(await patch(next), 200);
  assert.equal(updated.descriptionVersion, issue.descriptionVersion + 1);
  assert.equal(updated.description, 'Стало: @[' + f.viewer.id + ']\n\n![attachment](/api/issues/' + issue.key + '/attachments/' + own + ')');
  await rejected(await patch(doc(p(text('Устаревшая правка')))), 409, 'CONFLICT');
  const same = await response<Issue>(await patch(next, updated.descriptionVersion), 200);
  assert.equal(same.descriptionVersion, updated.descriptionVersion);
  const history = await response<Page<IssueHistory>>(await f.request(f.admin, path + '/history'), 200);
  assert.deepEqual(history.items.filter(({field}) => field === 'description').map(({before, after}) => [before, after]),
    [[issue.descriptionDocument, updated.descriptionDocument]]);
  const {rows} = await f.db.pool.query<{ids: string[]}>(
    "SELECT payload->'mentionIds' AS ids FROM outbox_events WHERE type='issue.updated' AND payload->>'issueId'=$1", [issue.id]);
  assert.deepEqual(rows, [{ids: [f.viewer.id]}]);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1', [f.viewer.id]);
  await f.db.pool.query('DELETE FROM issue_attachments WHERE id=$1', [own]);
  const kept = await response<Issue>(await patch(doc(p(text('Ещё правка '), mention(f.viewer.id)), media(own)), updated.descriptionVersion), 200);
  assert.equal(kept.descriptionDocument.content.length, 2);
});

test('hostile and oversized documents get 4xx, never 500', async (t) => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Проверка ввода'}), 201);
  const path = '/issues/' + issue.key;
  let deep: unknown = p(text('дно'));
  for (let level = 0; level < 600; level++) deep = {type: 'bulletList', content: [{type: 'listItem', content: [p(text('у')), deep]}]};
  const hostile: unknown[] = [
    doc(p(text('x', [{type: 'link', attrs: {href: 'javascript:alert(1)'}}]))),
    doc({type: 'html', value: '<img src=x onerror=alert(1)>'}),
    doc(p(text('x', [{type: 'textColor', attrs: {color: 'red;background:url(x)'}}]))),
    doc(deep),
    doc(...Array.from({length: 12000}, (_, index) => p(text('Строка ' + index)))),
    doc(p(text('я'.repeat(documentLimits.maxText + 1)))),
    {type: 'doc', version: 2, content: []},
    [doc()], 42, null,
  ];
  for (const description of hostile) {
    const res = await f.request(f.admin, path, 'PATCH', {description, descriptionVersion: issue.descriptionVersion});
    assert.ok(res.status >= 400 && res.status < 500, String(res.status));
    await res.body?.cancel();
  }
  await rejected(await f.request(f.admin, path + '/comments', 'POST', {body: doc({type: 'rule'})}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, path + '/comments', 'POST', {body: {type: 'doc'}}), 400, 'INVALID_INPUT');
  const fresh = await response<Issue>(await f.request(f.admin, path), 200);
  assert.equal(fresh.descriptionVersion, issue.descriptionVersion);
});

test('rich comments store documents, keep Markdown callers working and embed only this issue files', async (t) => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Акт расхождений'}), 201);
  const path = '/issues/' + issue.key + '/comments';
  const file = await attachment(f, issue.id, 'акт.pdf');
  const body = doc(p(text('Смотрите акт '), {type: 'emoji', attrs: {shortName: ':memo:', text: '📝'}}), media(file));
  const comment = await response<IssueComment>(await f.request(f.member, path, 'POST', {body}), 201);
  assert.deepEqual(comment.bodyDocument, body);
  assert.equal(comment.body, 'Смотрите акт 📝\n\n![attachment](/api/issues/' + issue.key + '/attachments/' + file + ')');
  const legacy = await response<IssueComment>(await f.request(f.member, path, 'POST', {body: 'Принято _без_ замечаний'}), 201);
  assert.equal(legacy.body, 'Принято _без_ замечаний');
  assert.deepEqual(legacy.bodyDocument, doc(p(text('Принято '), text('без', [{type: 'em'}]), text(' замечаний'))));
  const edited = await response<IssueComment>(await f.request(f.member, path + '/' + legacy.id, 'PATCH', {body: doc(p(text('Исправлено'))), version: legacy.version}), 200);
  assert.deepEqual(edited.bodyDocument, doc(p(text('Исправлено'))));
  const page = await response<Page<IssueComment>>(await f.request(f.viewer, path), 200);
  assert.deepEqual(page.items.map(({bodyDocument}) => bodyDocument.content.length).sort(), [1, 2]);
  const {rows} = await f.db.pool.query<{body: string}>('SELECT body FROM issue_comments WHERE issue_id=$1 ORDER BY created_at', [issue.id]);
  assert.deepEqual(rows.map(({body}) => body), ['Смотрите акт 📝\nакт.pdf', 'Исправлено']);
  await rejected(await f.request(f.viewer, path, 'POST', {body}), 403, 'FORBIDDEN');
});

test('checklist items toggle in place, sync for search and survive concurrent description edits', async (t) => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Приёмка', description: plan(f)}), 201);
  const item = (id: string) => '/issues/' + issue.key + '/checklist/' + id;
  const items = async () => (await f.db.pool.query(
    'SELECT local_id,done,text,assignee_ids FROM issue_checklist_items WHERE issue_id=$1 ORDER BY position', [issue.id])).rows;
  assert.deepEqual(await items(), [
    {local_id: 't1', done: false, text: 'Проверить пломбы @…', assignee_ids: [f.member.id]},
    {local_id: 't2', done: true, text: 'Открыть ворота', assignee_ids: []},
  ]);
  const edited = doc(...plan(f).content.slice(0, 3));
  await response(await f.request(f.admin, '/issues/' + issue.key, 'PATCH', {description: edited, descriptionVersion: issue.descriptionVersion}), 200);
  const toggled = await response<Issue>(await f.request(f.member, item('t1'), 'PUT', {state: 'DONE'}), 200);
  const list = toggled.descriptionDocument.content[2] as Extract<RichDocument['content'][number], {type: 'taskList'}>;
  assert.deepEqual(list.content.map((entry) => entry.type === 'taskItem' && entry.attrs.state), ['DONE', 'DONE']);
  assert.equal(toggled.descriptionDocument.content.length, 3);
  assert.deepEqual((await items()).map(({done}) => done), [true, true]);
  await rejected(await f.request(f.viewer, item('t1'), 'PUT', {state: 'TODO'}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.outsider, item('t1'), 'PUT', {state: 'TODO'}), 404, 'NOT_FOUND');
  await rejected(await f.request(f.member, item('нет'), 'PUT', {state: 'TODO'}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.member, item('t9'), 'PUT', {state: 'TODO'}), 404, 'NOT_FOUND');
  await rejected(await f.request(f.member, item('t1'), 'PUT', {state: 'готово'}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.member, '/issues/SHIP-999999/checklist/t1', 'PUT', {state: 'TODO'}), 404, 'NOT_FOUND');
  const legacy = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Старое', description: '- [ ] пункт'}), 201);
  await rejected(await f.request(f.member, '/issues/' + legacy.key + '/checklist/t1', 'PUT', {state: 'DONE'}), 404, 'NOT_FOUND');
});

test('Markdown input cannot reveal hidden people and re-saving does not notify existing mentions again', async (t) => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Сверка остатков'}), 201);
  const path = '/issues/' + issue.key;
  for (const hidden of [f.outsider.id, randomUUID()]) {
    const {error} = await response<{error: {code: string; message: string}}>(
      await f.request(f.admin, path + '/comments', 'POST', {body: 'Позвать @[' + hidden + ']'}), 400);
    assert.deepEqual(error, {code: 'INVALID_INPUT', message: 'Упомянутый пользователь недоступен для этой задачи.'});
  }
  await rejected(await f.request(f.admin, path, 'PATCH', {description: 'См. @[' + f.outsider.id + ']', descriptionVersion: issue.descriptionVersion}), 400, 'INVALID_INPUT');
  const comment = await response<IssueComment>(await f.request(f.admin, path + '/comments', 'POST', {
    body: doc(p(text('Сверить с '), mention(f.member.id))),
  }), 201);
  await response(await f.request(f.admin, path + '/comments/' + comment.id, 'PATCH', {body: 'Сверить с @[' + f.member.id + '] сегодня', version: comment.version}), 200);
  const indented = await response<Issue>(await f.request(f.admin, path, 'PATCH', {
    description: doc(p(text('    '), mention(f.viewer.id), text(' проверит'))), descriptionVersion: issue.descriptionVersion,
  }), 200);
  assert.equal(indented.descriptionVersion, issue.descriptionVersion + 1);
  const {rows} = await f.db.pool.query<{type: string; ids: string[] | null}>(
    `SELECT type,payload->'mentionIds' AS ids FROM outbox_events
     WHERE payload->>'issueId'=$1 AND type IN ('issue.commented','issue.comment.edited','issue.updated') ORDER BY position`, [issue.id]);
  assert.deepEqual(rows, [
    {type: 'issue.commented', ids: [f.member.id]},
    {type: 'issue.comment.edited', ids: []},
    {type: 'issue.updated', ids: [f.viewer.id]},
  ]);
});

test('legacy Markdown with embedded files and mentions can be re-saved as a document', async (t) => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Фото пломбы'}), 201);
  const file = await attachment(f, issue.id, 'пломба.jpg');
  const legacy = 'Пломба ![фото](/api/issues/' + issue.key + '/attachments/' + file + ') — @[' + f.viewer.id + ']';
  const saved = await response<Issue>(await f.request(f.admin, '/issues/' + issue.key, 'PATCH', {description: legacy, descriptionVersion: issue.descriptionVersion}), 200);
  await f.db.pool.query('DELETE FROM issue_attachments WHERE id=$1', [file]);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1', [f.viewer.id]);
  const next = {...saved.descriptionDocument, content: [...saved.descriptionDocument.content, p(text('Дополнено'))]};
  const resaved = await response<Issue>(await f.request(f.admin, '/issues/' + issue.key, 'PATCH', {description: next, descriptionVersion: saved.descriptionVersion}), 200);
  assert.equal(resaved.descriptionVersion, saved.descriptionVersion + 1);
});
