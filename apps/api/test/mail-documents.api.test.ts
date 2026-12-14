import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { defaultMailPreferences, type Issue } from '@taskcup/shared';
import { readMailbox } from './fixtures/greenmail';
import { eventually, mailFixture } from './fixtures/mail-test';
import { response } from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof mailFixture>>;
const doc = (...content: unknown[]) => ({type: 'doc', version: 1, content});
const p = (...content: unknown[]) => ({type: 'paragraph', content});
const text = (value: string, marks?: unknown[]) => marks ? {type: 'text', text: value, marks} : {type: 'text', text: value};
const mention = (id: string) => ({type: 'mention', attrs: {id}});
const file = (id: string) => ({type: 'mediaSingle', content: [{type: 'media', attrs: {type: 'file', id}}]});

async function attachment(f: Fixture, issueId: string, name: string) {
  const id = randomUUID();
  await f.db.pool.query(
    "INSERT INTO issue_attachments(id,issue_id,author_id,name,content_type,size,preview) VALUES($1,$2,$3,$4,'application/pdf',10,false)",
    [id, issueId, f.admin.id, name],
  );
  return id;
}

async function discussedIssue(f: Fixture) {
  const description = doc(
    {type: 'heading', attrs: {level: 2}, content: [text('План разгрузки')]},
    p(text('Согласовать с '), mention(f.member.id), text(' — '), text('срочно', [{type: 'strong'}]), text('.')),
    {type: 'panel', attrs: {panelType: 'warning'}, content: [p(text('Хрупкий груз: стекло <img src=x onerror=alert(1)>'))]},
    {type: 'taskList', content: [{type: 'taskItem', attrs: {localId: 't1', state: 'TODO'}, content: [text('Проверить пломбы')]}]},
    ...Array.from({length: 12}, (_, index) => p(text('Пункт ' + (index + 1) + ': сверить номер пломбы с накладной перевозчика.'))),
    p(text('ХВОСТ-ДОКУМЕНТА')),
  );
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST',
    {title: 'Разгрузка фуры', description, assigneeId: f.member.id}), 201);
  const path = '/issues/' + issue.key + '/comments';
  const act = await attachment(f, issue.id, 'акт-приёмки.pdf');
  const lost = await attachment(f, issue.id, 'черновик.pdf');
  await response(await f.request(f.admin, path, 'POST', {body: doc(
    p(text('Акт подписал '), mention(f.viewer.id), text(', черновик: '), {type: 'mediaInline', attrs: {type: 'file', id: lost}}), file(act),
  )}), 201);
  const legacy = await response<{id: string}>(await f.request(f.admin, path, 'POST',
    {body: 'Старый текст <script>alert(1)</script> и [ссылка](javascript:alert(1)) @[' + f.member.id + ']'}), 201);
  await f.db.pool.query('DELETE FROM issue_attachments WHERE id=$1', [lost]);
  return Object.assign(issue, {legacyCommentId: legacy.id});
}

function assertDocumentMail(mail: {html?: string | false; text?: string}, issue: Issue) {
  const html = String(mail.html);
  const plain = mail.text ?? '';
  const origin = new URL(process.env.APP_ORIGIN ?? 'http://localhost:5173').origin;
  for (const expected of ['<h2>План разгрузки</h2>', '@Ведущий Карандашей</span>', 'class="doc-panel doc-panel-warning" style="background:#fffae6;',
    '<strong>Warning</strong>', '☐</span> Проверить пломбы', '@Единый Переплётчик', '&lt;script&gt;alert(1)&lt;/script&gt;',
    'href="' + origin + '/browse/' + issue.key + '" rel="noopener noreferrer nofollow" target="_blank">📎 акт-приёмки.pdf</a>',
    '📎 …', 'Read more'])
    assert.ok(html.includes(expected), expected);
  for (const expected of ['План разгрузки', 'Согласовать с @Ведущий Карандашей — срочно.', '☐ Проверить пломбы',
    'Акт подписал @Единый Переплётчик, черновик:', 'акт-приёмки.pdf', 'Старый текст <script>alert(1)</script>', '@Ведущий Карандашей'])
    assert.ok(plain.includes(expected), expected);
  for (const body of [html, plain])
    for (const forbidden of ['ХВОСТ-ДОКУМЕНТА', '/api/issues', '@[', '**', 'черновик.pdf'])
      assert.ok(!body.includes(forbidden), forbidden);
  assert.doesNotMatch(html, /<script|<img|href="javascript:/);
}

test('issue and comment emails render rich documents with current names, issue-page file links and a block-safe cut', async t => {
  const f = await mailFixture(t);
  await f.configureSmtp();
  const recipient = await f.recipient(f.member);
  const issue = await discussedIssue(f);
  // The instant email is released only once the last comment has joined it: three changes can be queued before it.
  await eventually(async () => (await f.db.pool.query(
    "SELECT 1 FROM mail_delivery WHERE issue_id=$1 AND items @> jsonb_build_array(jsonb_build_object('commentId',$2::text))",
    [issue.id, issue.legacyCommentId],
  )).rowCount || undefined, 'changes were not queued');
  await f.db.pool.query('UPDATE mail_delivery SET available_at=now() WHERE issue_id=$1', [issue.id]);
  const mail = await eventually(async () => (await readMailbox(recipient))[0], 'issue email was not sent');
  assertDocumentMail(mail, issue);
});

test('the daily digest previews the same documents safely', async t => {
  const f = await mailFixture(t);
  await f.configureSmtp();
  const recipient = await f.recipient(f.member, {...defaultMailPreferences, digest: 'daily'});
  const issue = await discussedIssue(f);
  const delivery = await eventually(async () => {
    const {rows} = await f.db.pool.query<{id: string; count: number}>(`
      SELECT id,(jsonb_array_length(items)+(SELECT count(*) FROM mail_digest_items x WHERE x.delivery_id=mail_delivery.id))::int AS count
      FROM mail_delivery WHERE user_id=$1 AND digest`, [f.member.id]);
    return rows[0] && rows[0].count >= 3 ? rows[0] : undefined;
  }, 'changes did not reach the digest');
  await f.db.pool.query('UPDATE mail_delivery SET available_at=clock_timestamp() WHERE id=$1', [delivery.id]);
  const mail = await eventually(async () => (await readMailbox(recipient))[0], 'digest was not sent');
  assert.equal(mail.subject, 'Taskcup daily digest');
  assertDocumentMail(mail, issue);
});
