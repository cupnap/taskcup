import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { Pool } from 'pg';
import {
  checkDocument, documentToText, type Issue, type IssueComment, type IssueHistory, type Page, type RichDocument,
} from '@taskcup/shared';
import { migrate } from '../src/migrate';
import { issueFixture, response } from './issues-fixture';

const migrationFile = join(__dirname, '../migrations/issues/1550_issues_rich_documents.sql');
const flat = (text: string) => text.replace(/\s+/g, ' ').trim();
const plainText = (document: RichDocument, mentions: {id: string; name: string}[] = []) =>
  flat(documentToText(document, {mentionName: (id) => mentions.find((person) => person.id === id)?.name}));

type Fixture = Awaited<ReturnType<typeof issueFixture>>;

// Same people, projects and roles as apps/api/src/seed.ts; issues and comments are what users wrote before rich documents.
async function workspaceWithLegacyMarkdown(f: Fixture) {
  const [alexandra, maria, oleg, vera] = await Promise.all(
    ['Администратор Демо', 'Руководитель Проекта', 'Дежурный Сервисов', 'Наблюдатель Команды'].map((name) => f.user(name)),
  ) as [Fixture['admin'], Fixture['admin'], Fixture['admin'], Fixture['admin']];
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [alexandra.id]);
  const people = [alexandra, maria, oleg, vera];
  const projects: Record<string, string> = {};
  for (const [key, name, description, lead] of [
    ['MOB', 'Мобильный кабинет', 'Приложение для участников программы', maria],
    ['OPS', 'Внутренние сервисы', 'Инструменты команды эксплуатации', oleg],
  ] as const) {
    const {rows: [project]} = await f.db.pool.query<{id: string}>(
      'INSERT INTO projects(key,name,description,lead_id) VALUES ($1,$2,$3,$4) RETURNING id', [key, name, description, lead.id]);
    projects[key] = project!.id;
    for (const [index, person] of people.entries())
      await f.db.pool.query('INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,$3)',
        [project!.id, person.id, index === 0 || person === lead ? 'admin' : index === 3 ? 'viewer' : 'member']);
  }
  const m = '@[' + maria.id + ']';
  const o = '@[' + oleg.id + ']';
  const issues: [project: string, title: string, markdown: string | undefined, shown: string][] = [
    ['MOB', 'Приёмка поставки', '## Приёмка поставки\n\nПроверить **пломбы** на фуре и сверить количество с накладной.\n\n- паллеты: 12\n- коробки: 340\n\nОтветственная — ' + m + '.',
      'Приёмка поставки Проверить пломбы на фуре и сверить количество с накладной. • паллеты: 12 • коробки: 340 Ответственная — @Руководитель Проекта.'],
    ['MOB', 'Задержка машины', 'Склад Подольск, ворота 3.\nОкно разгрузки 09:00–11:00\n\n> Коллеги, машина задерживается.\n>> Когда будет?\n\n1. позвонить перевозчику\n2. обновить ETA',
      'Склад Подольск, ворота 3. Окно разгрузки 09:00–11:00 Коллеги, машина задерживается. Когда будет? 1. позвонить перевозчику 2. обновить ETA'],
    ['MOB', 'Сканер зависает', 'Ошибка сканера:\n\n```\nERROR timeout after 30000ms\n```\n\nСм. [регламент](https://wiki.example.com/scan) и <b>не</b> жмите [сюда](javascript:alert(1)).',
      'Ошибка сканера: ERROR timeout after 30000ms См. регламент и <b>не</b> жмите сюда.'],
    ['MOB', 'Остатки', '| Склад | Остаток |\n|---|---|\n| Подольск | 120 |\n\nООО &laquo;Ромашка&raquo; &amp; партнёры, \\*не жирный\\*',
      '| Склад | Остаток | |---|---| | Подольск | 120 | ООО «Ромашка» & партнёры, *не жирный*'],
    ['OPS', 'Повреждённая коробка', 'Фото повреждения: ![вмятина](/api/issues/MOB-1/attachments/0b1c2d3e-4f50-4617-8a9b-0c1d2e3f4a5b)\n\nЗадача для ' + o + ' и \\' + o,
      'Фото повреждения: Задача для @Дежурный Сервисов и ' + o],
    ['OPS', 'Расходники', '- [ ] заказать плёнку\n- [x] вызвать погрузчик\n\n~~пятница~~ понедельник',
      '• [ ] заказать плёнку • [x] вызвать погрузчик ~~пятница~~ понедельник'],
    ['OPS', 'Без описания', undefined, ''],
  ];
  const created = [];
  for (const [project, title, description, shown] of issues) {
    const issue = await response<Issue>(await f.request(alexandra, '/projects/' + projects[project] + '/issues', 'POST',
      description === undefined ? {title} : {title, description}), 201);
    created.push({issue, markdown: description ?? '', shown});
  }
  const comments: [issue: number, author: typeof maria, markdown: string, shown: string][] = [
    [0, maria, 'Принято, ' + m + ' проверила _всё_.', 'Принято, @Руководитель Проекта проверила всё.'],
    [1, oleg, 'Адрес:  \nг. Подольск,\\\nул. Складская, 7', 'Адрес: г. Подольск, ул. Складская, 7'],
    [4, maria, '`код` и <script>alert(1)</script>', 'код и <script>alert(1)</script>'],
  ];
  const written = [];
  for (const [index, author, body, shown] of comments) {
    const key = created[index]!.issue.key;
    const comment = await response<IssueComment>(await f.request(author, '/issues/' + key + '/comments', 'POST', {body}), 201);
    written.push({key, comment, markdown: body, shown});
  }
  return {alexandra, maria, issues: created, comments: written};
}

async function search(f: Fixture, person: Fixture['admin'], q: string) {
  const page = await response<{items: {key: string}[]}>(await f.request(person, '/query/search?' + new URLSearchParams({q})), 200);
  return page.items.map(({key}) => key).sort();
}

async function revertToStageOne(f: Fixture) {
  await f.db.pool.query(`BEGIN;
    DROP TABLE issue_checklist_items;
    ALTER TABLE issues DROP COLUMN description_doc, DROP COLUMN description_plain;
    ALTER TABLE issue_comments DROP COLUMN body_doc, DROP COLUMN body_plain;
    DELETE FROM taskcup_migrations WHERE name IN ('1550_issues_rich_documents.sql','1563_editor_plain_field_values.sql');
    COMMIT;`);
}

const storage = async (f: Fixture) => (await f.db.pool.query<{relname: string; relfilenode: string}>(
  "SELECT relname, relfilenode FROM pg_class WHERE relname IN ('issues','issue_comments') ORDER BY relname")).rows;

test('migration 1550 adds columns without rewriting tables and seed-era Markdown reads the same', async (t) => {
  const sql = (await readFile(migrationFile, 'utf8')).replace(/--[^\n]*/g, '');
  assert.doesNotMatch(sql, /\bUPDATE\b/i);
  const alters = sql.match(/ALTER TABLE[^;]+;/gi) ?? [];
  assert.equal(alters.length, 2);
  for (const alter of alters) assert.match(alter, /^ALTER TABLE \w+ ADD COLUMN \w+ jsonb;$/);
  const f = await issueFixture(t);
  const workspace = await workspaceWithLegacyMarkdown(f);
  const {alexandra, maria} = workspace;
  const before = {
    issues: await Promise.all(workspace.issues.map(async ({issue}) => (await response<Issue>(await f.request(maria, '/issues/' + issue.key), 200)).description)),
    comments: await Promise.all(workspace.comments.map(async ({key}) =>
      (await response<Page<IssueComment>>(await f.request(maria, '/issues/' + key + '/comments'), 200)).items.map(({body}) => body))),
    podolsk: await search(f, maria, 'text ~ "Подольск"'),
    seals: await search(f, maria, 'text ~ "пломбы"'),
  };
  assert.deepEqual(before.issues, workspace.issues.map(({markdown}) => markdown));
  assert.ok(before.podolsk.length >= 2 && before.seals.length === 1);
  const {rows: [unconverted]} = await f.db.pool.query<{issues: number; comments: number}>(
    'SELECT (SELECT count(*) FROM issues WHERE description_doc IS NOT NULL)::int AS issues, (SELECT count(*) FROM issue_comments WHERE body_doc IS NOT NULL)::int AS comments');
  assert.deepEqual(unconverted, {issues: 0, comments: 0});

  await revertToStageOne(f);
  await f.db.pool.query("INSERT INTO issue_comments(issue_id,author_id,body) SELECT id,$1,'Исходная строка Markdown' FROM issues", [alexandra.id]);
  const files = await storage(f);
  const pool = new Pool({connectionString: process.env.DATABASE_URL});
  t.after(() => pool.end());
  const started = performance.now();
  await migrate(pool, undefined, {maintenance: true});
  assert.ok(performance.now() - started < 3000, 'the migration holds its lock only for a catalogue change');
  assert.deepEqual(await storage(f), files, 'ADD COLUMN must not rewrite issues or comments');
  const {rows: columns} = await f.db.pool.query(
    `SELECT attrelid::regclass::text AS table, attname, attnotnull, atthasmissing FROM pg_attribute
     WHERE attrelid IN ('issues'::regclass,'issue_comments'::regclass)
       AND attname IN ('description_doc','body_doc') AND NOT attisdropped ORDER BY attname`);
  assert.deepEqual(columns, [
    {table: 'issue_comments', attname: 'body_doc', attnotnull: false, atthasmissing: false},
    {table: 'issues', attname: 'description_doc', attnotnull: false, atthasmissing: false},
  ]);

  for (const [index, {issue, markdown, shown}] of workspace.issues.entries()) {
    const read = await response<Issue>(await f.request(maria, '/issues/' + issue.key), 200);
    assert.equal(read.description, before.issues[index]);
    assert.equal(read.description, markdown);
    const check = checkDocument(read.descriptionDocument);
    assert.ok(check.ok, issue.key + ' ' + JSON.stringify(check));
    assert.deepEqual(check.document, read.descriptionDocument);
    assert.equal(plainText(read.descriptionDocument, read.mentions), shown, issue.key);
  }
  for (const [index, {key, comment, shown}] of workspace.comments.entries()) {
    const page = await response<Page<IssueComment>>(await f.request(maria, '/issues/' + key + '/comments'), 200);
    assert.deepEqual(page.items.filter(({body}) => body !== 'Исходная строка Markdown').map(({body}) => body), before.comments[index]);
    const read = page.items.find(({id}) => id === comment.id)!;
    assert.ok(checkDocument(read.bodyDocument).ok);
    assert.equal(plainText(read.bodyDocument, read.mentions), shown);
    const legacy = page.items.find(({body}) => body === 'Исходная строка Markdown')!;
    assert.deepEqual(legacy.bodyDocument, {type: 'doc', version: 1, content: [{type: 'paragraph', content: [{type: 'text', text: 'Исходная строка Markdown'}]}]});
  }
  assert.deepEqual(await search(f, maria, 'text ~ "Подольск"'), before.podolsk);
  assert.deepEqual(await search(f, maria, 'text ~ "пломбы"'), before.seals);

  const old = workspace.issues[0]!.issue;
  const fresh = await response<Issue>(await f.request(maria, '/issues/' + old.key), 200);
  const next = {type: 'doc', version: 1, content: [{type: 'paragraph', content: [{type: 'text', text: 'Пломбы проверены, '}, {type: 'text', text: 'расхождений нет', marks: [{type: 'strong'}]}]}]};
  const edited = await response<Issue>(await f.request(alexandra, '/issues/' + old.key, 'PATCH', {description: next, descriptionVersion: fresh.descriptionVersion}), 200);
  assert.deepEqual(edited.descriptionDocument, next);
  assert.equal(edited.description, 'Пломбы проверены, **расхождений нет**');
  const {rows: [stored]} = await f.db.pool.query('SELECT description, description_doc IS NOT NULL AS rich FROM issues WHERE id=$1', [old.id]);
  assert.deepEqual(stored, {description: 'Пломбы проверены, расхождений нет', rich: true});
  const {rows: recorded} = await f.db.pool.query("SELECT old_value, new_value FROM issue_history WHERE issue_id=$1 AND field='description'", [old.id]);
  assert.deepEqual(recorded, [{old_value: fresh.descriptionDocument, new_value: next}]);
  const history = await response<Page<IssueHistory>>(await f.request(maria, '/issues/' + old.key + '/history'), 200);
  const [shown] = history.items.filter(({field}) => field === 'description');
  assert.deepEqual(shown!.before, fresh.descriptionDocument);
  assert.deepEqual(shown!.after, next);
  assert.deepEqual(await search(f, maria, 'text ~ "расхождений"'), [old.key]);

  const comment = workspace.comments[0]!;
  const commentDoc = {type: 'doc', version: 1, content: [{type: 'paragraph', content: [{type: 'text', text: 'Исправлено документом'}]}]};
  const changed = await response<IssueComment>(await f.request(maria, '/issues/' + comment.key + '/comments/' + comment.comment.id, 'PATCH', {body: commentDoc, version: 1}), 200);
  assert.deepEqual(changed.bodyDocument, commentDoc);
  const {rows: [commentRow]} = await f.db.pool.query('SELECT body, body_doc IS NOT NULL AS rich FROM issue_comments WHERE id=$1', [comment.comment.id]);
  assert.deepEqual(commentRow, {body: 'Исправлено документом', rich: true});
  const markdownAgain = await response<Issue>(await f.request(alexandra, '/issues/' + workspace.issues[1]!.issue.key, 'PATCH',
    {description: 'Снова **Markdown**', descriptionVersion: (await response<Issue>(await f.request(maria, '/issues/' + workspace.issues[1]!.issue.key), 200)).descriptionVersion}), 200);
  assert.equal(markdownAgain.description, 'Снова **Markdown**');
  const {rows: [legacyRow]} = await f.db.pool.query('SELECT description_doc FROM issues WHERE id=$1', [workspace.issues[1]!.issue.id]);
  assert.deepEqual(legacyRow, {description_doc: markdownAgain.descriptionDocument});
});
