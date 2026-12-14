import assert from 'node:assert/strict';
import test from 'node:test';
import type {Page, ProjectComponent} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

test('component catalogue counts only issues visible to the caller on each page and serves count-free merge options', async t => {
  const f = await issueFixture(t);
  const catalogue = '/projects/' + f.main.id + '/components';
  const add = async (name: string) =>
    response<ProjectComponent>(await f.request(f.admin, catalogue, 'POST', {name}), 201);
  const first = await add('Акты передачи');
  const second = await add('Бланки возврата');
  const archived = await add('Годовой архив');
  await response(await f.request(f.admin, catalogue + '/' + archived.id, 'PATCH', {archived: true}), 200);
  const create = async (title: string, components: string[]) =>
    response<{id: string}>(await f.request(f.member, f.list, 'POST', {title, extensions: {components}}), 201);
  await create('Передать акты и бланки', [first.id, second.id]);
  const hidden = await create('Сверить конфиденциальный реестр', [first.id]);
  const deleted = await create('Убрать дубликат накладной', [first.id, second.id]);
  const {rows: [level]} = await f.db.pool.query<{id: string}>(
    "INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Для администрации',ARRAY['role:admin']) RETURNING id",
    [f.main.id],
  );
  await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1', [hidden.id, level!.id]);
  await f.db.pool.query('UPDATE issues SET deleted_at=now() WHERE id=$1', [deleted.id]);

  const page = async (user: typeof f.viewer, cursor?: string) => response<Page<ProjectComponent>>(
    await f.request(user, catalogue + '?' + new URLSearchParams({limit: '1', ...(cursor && {cursor})})), 200,
  );
  const viewerPage = await page(f.viewer);
  assert.deepEqual(viewerPage.items.map(item => [item.id, item.issueCount]), [[first.id, 1]]);
  assert.deepEqual((await page(f.viewer, viewerPage.nextCursor!)).items.map(item => [item.id, item.issueCount]), [[second.id, 1]]);
  assert.deepEqual((await page(f.admin)).items.map(item => [item.id, item.issueCount]), [[first.id, 2]]);
  await rejected(await f.request(f.outsider, catalogue), 404, 'NOT_FOUND');

  const optionsPath = catalogue + '/options';
  const options = await response<Page<{id: string; name: string}>>(await f.request(f.admin, optionsPath + '?limit=1'), 200);
  assert.deepEqual(options.items, [{id: first.id, name: first.name}]);
  assert.ok(options.nextCursor);
  const nextOptions = await response<Page<{id: string; name: string}>>(await f.request(f.admin,
    optionsPath + '?' + new URLSearchParams({limit: '1', cursor: options.nextCursor})), 200);
  assert.deepEqual(nextOptions, {items: [{id: second.id, name: second.name}], nextCursor: null});
  const filtered = await response<Page<{id: string; name: string}>>(await f.request(f.admin,
    optionsPath + '?' + new URLSearchParams({q: 'ГОДОВОЙ'})), 200);
  assert.deepEqual(filtered, {items: [], nextCursor: null});
  await rejected(await f.request(f.outsider, optionsPath), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, optionsPath + '?cursor=мусор'), 400, 'INVALID_INPUT');

  await f.db.pool.query("UPDATE permission_rules SET principals=ARRAY['author'] WHERE action='issue.view'");
  assert.deepEqual((await page(f.member)).items.map(item => [item.id, item.issueCount]), [[first.id, 1]]);
  assert.deepEqual((await page(f.viewer)).items.map(item => [item.id, item.issueCount]), [[first.id, 0]]);
});
