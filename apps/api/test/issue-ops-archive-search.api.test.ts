import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Issue } from '@taskcup/shared';
import { issueFixture, response } from './issues-fixture';

type Page = {items: {key: string}[]; count: number};

test('archived issues leave compact text and participant TQL scans and return after restore', async t => {
  const {request, admin, member, viewer, main, list} = await issueFixture(t);
  const kept = await response<Issue>(await request(member, list, 'POST', {
    title:'Сверить пломбы на рефрижераторе', description:'Пломба рефрижератора номер 4471',
  }), 201);
  const archived = await response<Issue>(await request(member, list, 'POST', {
    title:'Сверить пломбы на тягаче', description:'Пломба рефрижератора номер 4472',
  }), 201);
  for (const issue of [kept, archived])
    await response(await request(member, '/issues/' + issue.key + '/watchers', 'PUT'), 200);
  const project = (await response<{key: string}>(await request(admin, '/projects/' + main.id), 200)).key;
  const search = async (q: string) => (await response<Page>(
    await request(viewer, '/query/search?' + new URLSearchParams({q, limit:'50'})), 200)).items.map(item => item.key).sort();
  const queries = ['project = ' + project + ' AND text ~ "рефрижератора"', 'text ~ "рефрижератора"',
    'project = ' + project + ' AND watcher = currentUser()'];
  const titlePrefix = 'globalText ~ "тягач"';
  assert.deepEqual(await search(queries[0]!), [kept.key, archived.key].sort());
  assert.deepEqual(await search(titlePrefix), [archived.key]);
  await response(await request(admin, '/issues/' + archived.key + '/archive', 'POST'), 204);
  assert.deepEqual(await search(queries[0]!), [kept.key]);
  assert.deepEqual(await search(queries[1]!), [kept.key]);
  assert.deepEqual(await search(titlePrefix), []);
  const watched = async () => (await response<Page>(await request(member, '/query/search?' + new URLSearchParams({
    q:queries[2]!, limit:'50'})), 200)).items.map(item => item.key);
  assert.deepEqual(await watched(), [kept.key]);
  await response(await request(admin, '/issues/' + archived.key + '/restore-archive', 'POST'), 204);
  assert.deepEqual(await search(queries[0]!), [kept.key, archived.key].sort());
  assert.deepEqual(await search(titlePrefix), [archived.key]);
  assert.deepEqual((await watched()).sort(), [kept.key, archived.key].sort());
});

test('an archived issue keeps its read-only screen presentation and a deleted one does not', async t => {
  const {request, admin, member, list} = await issueFixture(t);
  const issue = await response<Issue>(await request(member, list, 'POST', {title:'Сверить акт приёмки склада'}), 201);
  await response(await request(admin, '/issues/' + issue.key + '/archive', 'POST'), 204);
  const screens = await response<{canPin: boolean; canConfigure: boolean}>(await request(member, '/issues/' + issue.key + '/screens'), 200);
  assert.equal(screens.canPin, false);
  assert.equal(screens.canConfigure, false);
  await response(await request(admin, '/issues/' + issue.key + '/restore-archive', 'POST'), 204);
  await response(await request(admin, '/issues/' + issue.key, 'DELETE'), 204);
  assert.equal((await request(member, '/issues/' + issue.key + '/screens')).status, 404);
});

test('an archived issue keeps its read-only security level and a deleted one does not', async t => {
  const {request, admin, member, list} = await issueFixture(t);
  const issue = await response<Issue>(await request(member, list, 'POST', {title:'Проверить пломбы архивной поставки'}), 201);
  await response(await request(admin, '/issues/' + issue.key + '/archive', 'POST'), 204);
  for (const actor of [member, admin]) {
    const security = await response<{levelId: string | null; levels: unknown[]}>(await request(actor, '/issues/' + issue.key + '/security'), 200);
    assert.equal(security.levelId, null);
    assert.deepEqual(security.levels, []);
  }
  await response(await request(admin, '/issues/' + issue.key + '/restore-archive', 'POST'), 204);
  await response(await request(admin, '/issues/' + issue.key, 'DELETE'), 204);
  assert.equal((await request(member, '/issues/' + issue.key + '/security')).status, 404);
});
