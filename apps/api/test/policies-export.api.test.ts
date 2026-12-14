import assert from 'node:assert/strict';
import {test} from 'node:test';
import {issueFixture, rejected, response} from './issues-fixture';

test('CSV policy denies fully blocked matches and labels only genuinely mixed visible results', async t => {
  const f = await issueFixture(t);
  const open = await f.project('WHARF');
  for (const project of [f.main, open]) {
    await response(await f.request(f.admin, '/projects/' + project.id + '/issues', 'POST', {
      title: 'Проверка накладной ' + project.key,
    }), 201);
  }
  const csv = (q: string) => f.request(f.admin, '/query/export?' + new URLSearchParams({q}));
  const status = async (q: string) => (await response<{scope: string}>(await f.request(f.admin,
    '/query/export-policy?' + new URLSearchParams({q})), 200)).scope;
  const rule = {name: 'Защита накладных', blocks: ['export'], projectIds: [f.main.id], exceptProjectIds: [], classifications: []};
  await f.db.pool.query('UPDATE policy_settings SET data_rules=$1', [JSON.stringify([rule])]);

  const blocked = await csv('project = SHIP');
  assert.equal(blocked.status, 403);
  await rejected(blocked, 403, 'POLICIES_EXPORT_DENIED');
  assert.equal(await status('project = SHIP'), 'blocked');
  assert.equal(await status('project = SHIP AND rank = 999'), 'blocked');
  const mixed = await csv('');
  assert.equal(mixed.status, 200);
  assert.equal(mixed.headers.get('x-taskcup-export-scope'), 'partial');
  assert.match(mixed.headers.get('content-disposition') ?? '', /issues-partial\.csv/);
  assert.match(await mixed.text(), /^Ключ задачи,Название\r\nWHARF-1,Проверка накладной WHARF\r\n$/u);
  assert.equal(await status(''), 'partial');
  assert.equal(await status('summary ~ "WHARF"'), 'full');
  assert.equal(await status('summary ~ "SHIP"'), 'blocked');
  assert.equal(await status('project = WHARF'), 'full');

  // WHARF is invisible to this reader. Its export policy must not change their result.
  await rejected(await f.request(f.viewer, '/query/export'), 403, 'POLICIES_EXPORT_DENIED');
  await f.db.pool.query('UPDATE policy_settings SET data_rules=$1', [JSON.stringify([{...rule, projectIds: [open.id]}])]);
  const viewer = await f.request(f.viewer, '/query/export');
  assert.equal(viewer.status, 200);
  assert.equal(viewer.headers.get('x-taskcup-export-scope'), 'full');
  assert.doesNotMatch(await viewer.text(), /WHARF/);
  await response(await f.request(f.admin, '/query/export-policy?q=unknownColumn%20%3D%201'), 400);
  await response(await f.request(f.admin, '/query/export-policy?filterId=bad'), 400);
});
