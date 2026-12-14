import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import type {Issue, QueryIssue} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';

test('changing the indexing language rebuilds existing documents and indexes later edits', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Les chevaux du dépôt', description: 'Inventaire des machines',
  }), 201);
  const count = async (q: string) => (await response<{count: number}>(await f.request(f.member,
    '/query/search?' + new URLSearchParams({q})), 200)).count;
  assert.equal(await count('summary ~ "cheval"'), 0);
  await response(await f.request(f.member, '/admin/settings', 'PATCH', {version: 1, indexingLanguage: 'french'}), 403);
  await response(await f.request(f.admin, '/admin/settings', 'PATCH', {version: 1, indexingLanguage: 'invalid'}), 400);
  const blocker = await f.db.pool.connect();
  try {
    await blocker.query("SELECT pg_advisory_lock(hashtextextended('taskcup:query:index-language',0))");
    await response(await f.request(f.admin, '/admin/settings', 'PATCH', {version: 1, indexingLanguage: 'french'}), 200);
    await response(await f.request(f.admin, '/admin/settings', 'PATCH', {version: 1, indexingLanguage: 'german'}), 409);
    assert.equal(await count('summary ~ "cheval"'), 0);
    await response(await f.request(f.admin, '/issues/' + issue.key, 'PATCH', {
      title: 'Les chevaux du dépôt nord',
    }), 200);
    assert.equal(await count('summary ~ "cheval"'), 0);
  } finally {
    await blocker.query("SELECT pg_advisory_unlock(hashtextextended('taskcup:query:index-language',0))");
    blocker.release();
  }

  const deadline = Date.now() + 10_000;
  while (await count('summary ~ "cheval"') !== 1 && Date.now() < deadline) await delay(50);
  assert.equal(await count('summary ~ "cheval"'), 1);
  await response(await f.request(f.member, '/issues/' + issue.key + '/comments', 'POST', {
    body: 'Les barrières du chantier protègent les chevaux.',
    visibility: {type: 'role', id: 'member'},
  }), 201);
  const search = async (viewer: typeof f.member, q: string) => response<{items: QueryIssue[]}>(await f.request(
    viewer, '/query/search?' + new URLSearchParams({q}),
  ), 200);
  assert.deepEqual((await search(f.viewer, 'comment ~ "barrière"')).items, []);
  assert.deepEqual((await search(f.viewer, 'text ~ "barrière"')).items, []);
  assert.deepEqual((await search(f.member, 'comment ~ "barrière"')).items.map(({key}) => key), [issue.key]);
  const global = async (viewer: typeof f.member, text: string) => response<{items: QueryIssue[]}>(await f.request(
    viewer, '/query/global?' + new URLSearchParams({text}),
  ), 200);
  assert.deepEqual((await global(f.viewer, 'barrière')).items, []);
  const [viewerResult] = (await global(f.viewer, 'cheval')).items;
  assert.equal(viewerResult?.key, issue.key);
  assert.doesNotMatch(viewerResult?.highlight ?? '', /barrières/);
  assert.match((await global(f.member, 'cheval')).items[0]?.highlight ?? '', /barrières/);

  await response(await f.request(f.admin, '/issues/' + issue.key + '/comments', 'POST', {
    body: 'Les journaux sont disponibles.',
  }), 201);
  assert.equal(await count('comment ~ "journal"'), 1);
  assert.equal(await count('description ~ "cheval"'), 0);

  await response(await f.request(f.admin, '/issues/' + issue.key + '/comments', 'POST', {
    body: 'Les chevaux figurent dans les journaux du dépôt.',
  }), 201);
  assert.equal(await count('text ~ "cheval"'), 1);
  assert.equal(await count('summary ~ "cheval" AND comment ~ "journal"'), 1);
  assert.equal(await count('summary !~ "cheval"'), 0);
  assert.equal(await count('summary ~ "cheval" OR comment ~ "cheval"'), 1);
  const elsewhere = await response<{count: number}>(await f.request(f.outsider,
    '/query/search?' + new URLSearchParams({q: 'text ~ "cheval"'})), 200);
  assert.equal(elsewhere.count, 0);
});
