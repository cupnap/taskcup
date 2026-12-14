import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';

test('TQL sorts and filters associated design and page counts, including negation and visibility', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query("UPDATE policy_settings SET outgoing_domains=ARRAY['127.0.0.1']");
  const search = async (q: string) => {
    const res = await response<{items: {key: string}[]; count: number}>(await f.request(f.viewer,
      '/query/search?' + new URLSearchParams({q: 'project = SHIP AND ' + q})), 200);
    return {keys: res.items.map(issue => issue.key), count: res.count};
  };
  assert.deepEqual(await search('externalLinkCount > 0'), {keys: [], count: 0});
  const first = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Макеты ночной приёмки'}), 201);
  const second = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Инструкция оператору'}), 201);
  const third = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Закрытый макет тарифов'}), 201);
  const root = (issue: Issue) => '/issues/' + issue.key + '/external-links';
  const create = async (issue: Issue, kind: 'page' | 'design', sequence: number) => response<{id: string}>(
    await f.request(f.member, root(issue), 'POST', {
      kind, title: 'Согласовать размещение выгрузки ' + sequence,
      url: kind === 'design' ? 'https://www.figma.com/design/Ab12Cd34Ef/Ship?node-id=1-' + sequence : 'https://wiki.example.test/Page-' + sequence,
      display: 'url',
    }), 201);
  await create(first, 'design', 21);
  const moved = await create(first, 'design', 22);
  await create(second, 'page', 11);
  await create(third, 'design', 34);
  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels',
    'POST', {name: 'Только диспетчер', principals: ['role:admin']}), 201);
  await response(await f.request(f.admin, '/issues/' + third.key + '/security', 'PUT', {levelId: level.id}), 204);
  assert.deepEqual(await search('externalLinkCount > 0 ORDER BY externalLinkCount DESC'), {keys: [first.key, second.key], count: 2});
  const orderedPage = async (cursor?: string) => {
    const params = new URLSearchParams({q: 'project = SHIP AND externalLinkCount > 0 ORDER BY externalLinkCount DESC', limit: '1'});
    if (cursor) params.set('cursor', cursor);
    return response<{items: {key: string}[]; count: number; nextCursor: string | null}>(
      await f.request(f.viewer, '/query/search?' + params), 200);
  };
  const firstPage = await orderedPage();
  assert.deepEqual(firstPage.items.map(({key}) => key), [first.key]);
  assert.equal(firstPage.count, 2);
  assert.ok(firstPage.nextCursor);
  const lastPage = await orderedPage(firstPage.nextCursor);
  assert.deepEqual(lastPage.items.map(({key}) => key), [second.key]);
  assert.equal(lastPage.count, 2);
  assert.equal(lastPage.nextCursor, null);
  assert.deepEqual(await search('design[totalCount] != 0 ORDER BY design[totalCount]'), {keys: [first.key], count: 1});
  assert.deepEqual(await search('linkedPageCount = 1'), {keys: [second.key], count: 1});
  await response(await f.request(f.member, root(first) + '/' + moved.id, 'PUT', {
    kind: 'page', display: 'url', title: 'Проверка по регламенту', url: 'https://wiki.example.test/Rules', version: 1,
  }), 200);
  assert.deepEqual(await search('design[totalCount] = 1'), {keys: [first.key], count: 1});
  await response(await f.request(f.member, root(first) + '/' + moved.id + '?version=2', 'DELETE'), 204);
  assert.deepEqual(await search('linkedPageCount = 1'), {keys: [second.key], count: 1});
});
