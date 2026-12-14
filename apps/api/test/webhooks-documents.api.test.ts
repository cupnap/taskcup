import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { markdownToDocument, webhookPayloadSchema, type Issue, type IssueComment, type WebhookPayload } from '@taskcup/shared';
import { issueFixture, response } from './issues-fixture';

type IssueObject = Extract<WebhookPayload['objects'][number], {kind: 'issue'}>;
const doc = (...content: unknown[]) => ({type: 'doc', version: 1, content});
const p = (...content: unknown[]) => ({type: 'paragraph', content});
const text = (value: string, marks?: unknown[]) => marks ? {type: 'text', text: value, marks} : {type: 'text', text: value};

async function receiving(t: TestContext) {
  const previous = process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST = '127.0.0.1';
  t.after(() => {
    if (previous === undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST = previous;
  });
  const f = await issueFixture(t);
  const received: {path: string; body: WebhookPayload}[] = [];
  const receiver = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      received.push({path: req.url ?? '', body: JSON.parse(Buffer.concat(chunks).toString())});
      res.writeHead(204).end();
    });
  });
  await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => { receiver.closeAllConnections(); return new Promise<void>(resolve => receiver.close(() => resolve())); });
  const address = receiver.address();
  assert.ok(address && typeof address === 'object');
  const events = ['issue.created', 'issue.updated', 'issue.commented'];
  for (const [path, tql] of [['/all', ''], ['/filtered', 'labels IN (склад)']] as const)
    await response(await f.request(f.admin, '/projects/' + f.main.id + '/webhooks', 'POST',
      {name: 'Склад ' + path, url: 'http://127.0.0.1:' + address.port + path, events, tql}), 201);
  async function delivered(event: string, count: number) {
    const until = Date.now() + 8000;
    for (;;) {
      const matches = received.filter(({body}) => body.event === event);
      if (matches.length >= count || Date.now() > until) return matches;
      await delay(25);
    }
  }
  return {...f, received, delivered};
}

function issueOf(payload: WebhookPayload) {
  const [object] = payload.objects;
  assert.equal(object?.kind, 'issue');
  return object as IssueObject;
}

test('issue and comment payloads carry Markdown text and the versioned document for rich and legacy Markdown rows', async t => {
  const f = await receiving(t);
  const rich = doc(
    {type: 'heading', attrs: {level: 2}, content: [text('Приёмка')]},
    p(text('Позвать '), {type: 'mention', attrs: {id: f.member.id}}, text(' — '), text('срочно', [{type: 'strong'}])),
    {type: 'taskList', content: [{type: 'taskItem', attrs: {localId: 'seal', state: 'TODO'}, content: [text('Проверить пломбы')]}]},
  );
  const legacy = 'Старое описание <script>alert(1)</script> и **жирный** текст @[' + f.member.id + ']';
  const richIssue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Приёмка фуры', description: rich, labels: ['склад']}), 201);
  const legacyIssue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Возврат', description: legacy, labels: ['склад']}), 201);
  const created = await f.delivered('issue.created', 4);
  assert.equal(created.length, 4);
  for (const {path, body} of created) {
    assert.deepEqual(webhookPayloadSchema.parse(body), body);
    const issue = issueOf(body);
    const expected = issue.id === richIssue.id ? richIssue : legacyIssue;
    assert.equal(issue.fields?.description, expected.description, path);
    assert.deepEqual(issue.fields?.descriptionDocument, expected.descriptionDocument, path);
    assert.equal(issue.fields?.descriptionDocument.version, 1);
  }
  const richPayload = issueOf(created.find(({body}) => issueOf(body).id === richIssue.id)!.body);
  assert.equal(richPayload.fields!.description, '## Приёмка\n\nПозвать @[' + f.member.id + '] — **срочно**\n\n- [ ] Проверить пломбы');
  const legacyPayload = issueOf(created.find(({body}) => issueOf(body).id === legacyIssue.id)!.body);
  assert.equal(legacyPayload.fields!.description, legacy);
  assert.deepEqual(legacyPayload.fields!.descriptionDocument, markdownToDocument(legacy));
  assert.ok(!JSON.stringify(legacyPayload.fields!.descriptionDocument).includes('"html"'));

  const file = randomUUID();
  await f.db.pool.query(
    "INSERT INTO issue_attachments(id,issue_id,author_id,name,content_type,size,preview) VALUES($1,$2,$3,'пломба.jpg','image/jpeg',10,true)",
    [file, richIssue.id, f.admin.id]);
  const next = doc(p(text('Пломба сорвана')), {type: 'mediaSingle', content: [{type: 'media', attrs: {type: 'file', id: file}}]});
  const updated = await response<Issue>(await f.request(f.admin, '/issues/' + richIssue.key, 'PATCH',
    {description: next, descriptionVersion: richIssue.descriptionVersion}), 200);
  const [change] = await f.delivered('issue.updated', 2);
  const changed = issueOf(change!.body);
  assert.equal(changed.fields?.description, 'Пломба сорвана\n\n![attachment](/api/issues/' + richIssue.key + '/attachments/' + file + ')');
  assert.equal(changed.fields?.description, updated.description);
  assert.deepEqual(changed.fields?.descriptionDocument, next);
  assert.deepEqual(changed.changes, [{field: 'description', before: richIssue.description, after: updated.description}]);

  const comments = '/issues/' + legacyIssue.key + '/comments';
  const richComment = await response<IssueComment>(await f.request(f.member, comments, 'POST',
    {body: doc(p(text('Принято '), text('без замечаний', [{type: 'em'}])))}), 201);
  const oldComment = await response<IssueComment>(await f.request(f.member, comments, 'POST',
    {body: '<img src=x onerror=alert(1)> _курсив_'}), 201);
  const commented = await f.delivered('issue.commented', 4);
  assert.equal(commented.length, 4);
  for (const {body} of commented) {
    assert.deepEqual(webhookPayloadSchema.parse(body), body);
    const {comment} = issueOf(body);
    const expected = comment?.id === richComment.id ? richComment : oldComment;
    assert.deepEqual(comment, {id: expected.id, body: expected.body, bodyDocument: expected.bodyDocument});
  }
  assert.equal(richComment.body, 'Принято _без замечаний_');
  assert.equal(oldComment.body, '<img src=x onerror=alert(1)> _курсив_');
});

test('the OpenAPI webhook schema documents version 1 rich documents next to the Markdown fields', async t => {
  const f = await issueFixture(t);
  type Schema = {properties?: Record<string, Schema>; items?: Schema; anyOf?: Schema[]; const?: unknown; description?: string; required?: string[]};
  const spec = await response<{webhooks: {TaskcupEventV1: {post: {requestBody: {content: {'application/json': {schema: Schema}}}}}}}>(
    await f.request(f.admin, '/openapi.json'), 200);
  const payload = spec.webhooks.TaskcupEventV1.post.requestBody.content['application/json'].schema;
  const issue = payload.properties!.objects!.items!.anyOf!.find(schema => schema.properties?.kind?.const === 'issue')!;
  const fields = issue.properties!.fields!;
  assert.match(fields.properties!.description!.description!, /^Markdown/);
  for (const document of [fields.properties!.descriptionDocument!, issue.properties!.comment!.properties!.bodyDocument!]) {
    assert.equal(document.properties!.version!.const, 1);
    assert.equal(document.properties!.type!.const, 'doc');
    assert.match(document.description!, /Atlassian Document Format/);
  }
  assert.ok(fields.required!.includes('descriptionDocument'));
});
