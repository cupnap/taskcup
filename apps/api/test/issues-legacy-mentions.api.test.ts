import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { Pool } from 'pg';
import { documentToText, type Issue, type IssueActivityItem, type IssueComment, type IssuePerson, type Page } from '@taskcup/shared';
import { forgetCompletedBackfills } from '../src/core/backfill-readiness';
import { Backfills } from '../src/core/backfills';
import { legacySearchBackfills } from '../src/modules/query/document-backfill';
import { migrate } from '../src/migrate';
import { createAppWithPausedBackfills, drainBackfills } from './backfill-fixture';
import { revertDerivedColumns } from './issues-derived-migrations';
import { issueFixture, response, type IssueTestUser } from './issues-fixture';
import { mentionedPeople, markdownWithUncheckedMentions, token } from './legacy-mentions-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
const doc = (...content: unknown[]) => ({type: 'doc', version: 1, content});
const p = (...content: unknown[]) => ({type: 'paragraph', content});
const text = (value: string) => ({type: 'text', text: value});
const mention = (id: string) => ({type: 'mention', attrs: {id}});
const migrationFile = join(__dirname, '../migrations/issues/1552_issues_derived_columns.sql');

const member = (f: Fixture): IssuePerson[] => [{id: f.member.id, name: 'Ведущий Карандашей'}];
const names = (mentions: IssuePerson[] | undefined) => (mentions ?? []).map(({name}) => name);

async function issueWithUncheckedMentions(f: Fixture, ids: readonly string[]) {
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Приёмка поставки в старом формате'}), 201);
  await f.db.pool.query('UPDATE issues SET description=$2,description_doc=NULL,unchecked_mentions=true WHERE id=$1', [issue.id, markdownWithUncheckedMentions(ids)]);
  const {rows: [comment]} = await f.db.pool.query<{id: string}>(
    'INSERT INTO issue_comments(issue_id,author_id,body,unchecked_mentions) VALUES($1,$2,$3,true) RETURNING id',
    [issue.id, f.admin.id, 'Комментарий в старом формате: ' + ids.map(token).join(' ')]);
  return {issue, commentId: comment!.id};
}

async function card(f: Fixture, person: IssueTestUser, key: string) {
  return response<Issue>(await f.request(person, '/issues/' + key), 200);
}

test('legacy Markdown shows names only of mentioned people who may view the issue, in the card, comments and activity', async t => {
  const f = await issueFixture(t);
  const people = await mentionedPeople(f);
  const {issue, commentId} = await issueWithUncheckedMentions(f, people.all);
  const path = '/issues/' + issue.key;
  for (const reader of [f.admin, f.member, f.viewer]) {
    const read = await card(f, reader, issue.key);
    assert.deepEqual(read.mentions, member(f));
    assert.equal(read.description, markdownWithUncheckedMentions(people.all));
    const one = await response<IssueComment>(await f.request(reader, path + '/comments/' + commentId), 200);
    assert.deepEqual(one.mentions, member(f));
    const page = await response<Page<IssueComment>>(await f.request(reader, path + '/comments'), 200);
    assert.deepEqual(page.items.map(({mentions}) => mentions), [member(f)]);
    const activity = await response<Page<IssueActivityItem>>(await f.request(reader, path + '/activity?kind=all'), 200);
    const comments = activity.items.flatMap((item) => item.kind === 'comment' ? [item.comment] : []);
    assert.deepEqual(comments.map(({mentions}) => mentions), [member(f)]);
  }
  const body = JSON.stringify(await card(f, f.viewer, issue.key));
  for (const secret of ['Оператор Гобеленов', 'Проектный Аудитор', 'Робот выгрузки', '@bots.example.test'])
    assert.ok(!body.includes(secret), secret);

  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')", [f.main.id, f.outsider.id]);
  assert.deepEqual(names((await card(f, f.viewer, issue.key)).mentions), ['Ведущий Карандашей', 'Оператор Гобеленов']);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')", [f.main.id, people.service]);
  assert.deepEqual(names((await card(f, f.viewer, issue.key)).mentions), ['Ведущий Карандашей', 'Оператор Гобеленов', 'Робот выгрузки 1С']);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1', [f.member.id]);
  assert.deepEqual(names((await card(f, f.viewer, issue.key)).mentions), ['Оператор Гобеленов', 'Робот выгрузки 1С']);
});

test('archiving a issue with legacy Markdown preserves readable description mentions and continues to hide outsider names', async t => {
  const f = await issueFixture(t);
  const {issue} = await issueWithUncheckedMentions(f, [f.member.id, f.outsider.id]);
  assert.deepEqual((await card(f, f.viewer, issue.key)).mentions, member(f));

  await response(await f.request(f.admin, '/issues/' + issue.key + '/archive', 'POST'), 204);
  const archived = await card(f, f.viewer, issue.key);
  assert.ok(archived.archivedAt);
  assert.deepEqual(archived.mentions, member(f));

  const hidden = await f.request(f.outsider, '/issues/' + issue.key);
  const absent = await f.request(f.outsider, '/issues/UNUSED-1');
  assert.equal(hidden.status, 404);
  assert.equal(absent.status, 404);
  assert.deepEqual(await hidden.json(), await absent.json());

  await response(await f.request(f.admin, '/issues/' + issue.key + '/restore-archive', 'POST'), 204);
  assert.deepEqual((await card(f, f.viewer, issue.key)).mentions, member(f));
});

test('editing legacy Markdown keeps its mentions checked, while text written with checked mentions keeps names of people who left', async t => {
  const f = await issueFixture(t);
  const people = await mentionedPeople(f);
  const {issue} = await issueWithUncheckedMentions(f, people.all);
  const path = '/issues/' + issue.key;
  const stage = await card(f, f.admin, issue.key);
  const converted = {...stage.descriptionDocument, content: [...stage.descriptionDocument.content, p(text('Дополнено в редакторе'))]};
  const saved = await response<Issue>(await f.request(f.admin, path, 'PATCH', {description: converted, descriptionVersion: stage.descriptionVersion}), 200);
  assert.ok(saved.descriptionDocument.content.length > stage.descriptionDocument.content.length);
  assert.deepEqual(saved.mentions, member(f));
  assert.deepEqual((await card(f, f.viewer, issue.key)).mentions, member(f));

  const rich = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Новая задача с документом', description: doc(p(text('Согласовать с '), mention(f.viewer.id))),
  }), 201);
  const markdown = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Новая задача в Markdown', description: 'Согласовать с ' + token(f.viewer.id),
  }), 201);
  const comment = await response<IssueComment>(await f.request(f.admin, path + '/comments', 'POST', {body: 'Новый комментарий для ' + token(f.viewer.id)}), 201);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1', [f.viewer.id]);
  const viewer = [{id: f.viewer.id, name: 'Единый Переплётчик'}];
  assert.deepEqual((await card(f, f.member, rich.key)).mentions, viewer);
  assert.deepEqual((await card(f, f.member, markdown.key)).mentions, viewer);
  assert.deepEqual((await response<IssueComment>(await f.request(f.member, path + '/comments/' + comment.id), 200)).mentions, viewer);
  const page = await response<Page<IssueComment>>(await f.request(f.member, path + '/comments'), 200);
  const byId = new Map(page.items.map((item) => [item.id, item.mentions]));
  assert.deepEqual(byId.get(comment.id), viewer);
  assert.equal([...byId.values()].filter((mentions) => JSON.stringify(mentions) === JSON.stringify(member(f))).length, 1);
});

test('migration 1552 marks every existing description and comment as unchecked without rewriting tables; new text starts checked', async t => {
  const sql = await readFile(migrationFile, 'utf8');
  assert.deepEqual(sql.match(/ALTER TABLE \w+ (?:ADD|ALTER) COLUMN unchecked_mentions[^;]*;/g), [
    'ALTER TABLE issues ADD COLUMN unchecked_mentions boolean NOT NULL DEFAULT true;',
    'ALTER TABLE issues ALTER COLUMN unchecked_mentions SET DEFAULT false;',
    'ALTER TABLE issue_comments ADD COLUMN unchecked_mentions boolean NOT NULL DEFAULT true;',
    'ALTER TABLE issue_comments ALTER COLUMN unchecked_mentions SET DEFAULT false;',
  ]);
  const f = await issueFixture(t);
  const before = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Задача до миграции', description: 'Для ' + token(f.member.id)}), 201);
  await response(await f.request(f.admin, '/issues/' + before.key + '/comments', 'POST', {body: 'Комментарий до миграции'}), 201);
  await revertDerivedColumns(f.db.pool);
  const storage = async () => (await f.db.pool.query(
    "SELECT relname, relfilenode FROM pg_class WHERE relname IN ('issues','issue_comments') ORDER BY relname")).rows;
  const files = await storage();
  const pool = new Pool({connectionString: process.env.DATABASE_URL});
  t.after(() => pool.end());
  await migrate(pool, undefined, {maintenance: true});
  assert.deepEqual(await storage(), files, 'ADD COLUMN must not rewrite issues or comments');
  const after = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Задача после миграции', description: 'Для ' + token(f.member.id)}), 201);
  await response(await f.request(f.admin, '/issues/' + after.key + '/comments', 'POST', {body: 'Комментарий после миграции'}), 201);
  const {rows} = await f.db.pool.query(`SELECT i.title, i.unchecked_mentions AS issue, c.unchecked_mentions AS comment
    FROM issues i JOIN issue_comments c ON c.issue_id=i.id ORDER BY i.number`);
  assert.deepEqual(rows, [
    {title: 'Задача до миграции', issue: true, comment: true},
    {title: 'Задача после миграции', issue: false, comment: false},
  ]);
  assert.deepEqual((await card(f, f.viewer, before.key)).mentions, member(f));
});

test('TQL matches converted historical text while names of unchecked mentions stay out of queries and snippets', async t => {
  const f = await issueFixture(t);
  const people = await mentionedPeople(f);
  const {issue, commentId} = await issueWithUncheckedMentions(f, people.all);
  const path = '/issues/' + issue.key;
  const old = await card(f, f.admin, issue.key);
  const comment = await response<IssueComment>(await f.request(f.admin, path + '/comments/' + commentId), 200);
  await response(await f.request(f.admin, path, 'PATCH', {descriptionVersion: old.descriptionVersion,
    description: {...old.descriptionDocument, content: [p(text('Пломбы '), mention(f.member.id)), ...old.descriptionDocument.content]}}), 200);
  await response(await f.request(f.admin, path + '/comments/' + commentId, 'PATCH', {version: comment.version,
    body: {...comment.bodyDocument, content: [p(text('Рефрижератор '), mention(f.member.id)), ...comment.bodyDocument.content]}}), 200);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1', [f.member.id]);
  assert.deepEqual(names((await card(f, f.viewer, issue.key)).mentions), []);
  const search = async (q: string) =>
    (await response<Page<{key: string; highlight: string}>>(await f.request(f.viewer,
      '/query/search?' + new URLSearchParams({q})), 200)).items;
  for (const query of ['description ~ "Пломбы"', 'text ~ "Рефрижератор"']) {
    const [hit] = await search(query);
    assert.equal(hit?.key, issue.key);
    assert.doesNotMatch(hit!.highlight, /Ведущий|Карандашей|Гобеленов/);
  }
  assert.deepEqual(await search('text ~ "Карандашей"'), []);
});

test('migration 1559 removes indexed historical mention names and keeps authored text, documents and versions', async t => {
  const f = await issueFixture(t, createAppWithPausedBackfills);
  const {issue, commentId} = await issueWithUncheckedMentions(f, [f.member.id, f.outsider.id]);
  const path = '/issues/' + issue.key;
  const commentPath = path + '/comments/' + commentId;
  const old = await card(f, f.admin, issue.key);
  const comment = await response<IssueComment>(await f.request(f.admin, commentPath), 200);
  const saved = await response<Issue>(await f.request(f.admin, path, 'PATCH', {descriptionVersion: old.descriptionVersion,
    description: doc(p(text('Проверить пломбы с '), mention(f.member.id)))}), 200);
  const savedComment = await response<IssueComment>(await f.request(f.admin, commentPath, 'PATCH', {version: comment.version,
    body: doc(p(text('Осмотреть рефрижератор с '), mention(f.member.id)))}), 200);
  const context = {mentionName: () => member(f)[0]!.name};
  // Recreate the projections produced before the historical mention fix.
  await f.db.pool.query('UPDATE issues SET description=$2 WHERE id=$1', [issue.id, documentToText(saved.descriptionDocument, context)]);
  await f.db.pool.query('UPDATE issue_comments SET body=$2 WHERE id=$1', [commentId, documentToText(savedComment.bodyDocument, context)]);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1', [f.member.id]);
  const search = async (q: string) =>
    (await response<Page<{key: string; highlight: string | null}>>(await f.request(f.viewer,
      '/query/search?' + new URLSearchParams({q})), 200)).items;
  await f.db.pool.query('DELETE FROM taskcup_migrations WHERE name=$1', ['1559_issues_safe_legacy_search.sql']);
  await f.db.pool.query("DELETE FROM core_backfills WHERE name IN ('issues.legacy_issue_search','issues.legacy_comment_search')");
  const pool = new Pool({connectionString: process.env.DATABASE_URL});
  await migrate(pool, undefined, {maintenance: true}).finally(() => pool.end());
  forgetCompletedBackfills(f.readiness, legacySearchBackfills);

  const projections = async () => (await f.db.pool.query<{description: string; body: string}>(
    'SELECT i.description,c.body FROM issues i JOIN issue_comments c ON c.issue_id=i.id WHERE i.id=$1 AND c.id=$2',
    [issue.id, commentId],
  )).rows[0]!;
  const storedBefore = await projections();
  for (const value of Object.values(storedBefore)) assert.match(value, /Ведущий/, 'migration defers projection rewrites');
  const checkSearch = async () => {
    for (const [field, word] of [['description', 'пломбы'], ['comment', 'рефрижератор']]) {
      assert.deepEqual(await search(field + ' ~ "Карандашей"'), []);
      const hits = await search(field + ' ~ "' + word + '"');
      assert.deepEqual(hits.map(({key}) => key), [issue.key]);
      assert.ok(hits[0]?.highlight?.includes('⟦' + word + '⟧'));
      assert.doesNotMatch(hits[0]?.highlight ?? '', /Ведущий|Карандашей/);
    }
    assert.deepEqual(await search('simpleText ~ "Ведущий"'), []);
  };
  await checkSearch();
  await drainBackfills(f.app.get(Backfills));
  assert.deepEqual(await projections(), {
    description: 'Проверить пломбы с @…', body: 'Осмотреть рефрижератор с @…',
  });
  await checkSearch();
  const read = await card(f, f.viewer, issue.key);
  const readComment = await response<IssueComment>(await f.request(f.viewer, commentPath), 200);
  assert.deepEqual(read.descriptionDocument, saved.descriptionDocument);
  assert.equal(read.descriptionVersion, saved.descriptionVersion);
  assert.equal(read.updatedAt, saved.updatedAt);
  assert.deepEqual(readComment.bodyDocument, savedComment.bodyDocument);
  assert.equal(readComment.version, savedComment.version);
  assert.equal(readComment.editedAt, savedComment.editedAt);
});
