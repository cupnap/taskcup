import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {issueFixture, rejected, response} from './issues-fixture';

test('an external page gadget uses current page permissions independently of its shared dashboard', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query("UPDATE policy_settings SET outgoing_domains=ARRAY['127.0.0.1']");
  const gadget = {id: randomUUID(), kind: 'externalPage', column: 0,
    source: {kind: 'page', projectId: f.main.id, id: randomUUID()}};
  const dashboard = {name: 'Регламент диспетчерской', widgets: [gadget], share: {kind: 'all'}};
  await rejected(await f.request(f.admin, '/dashboards', 'POST', dashboard), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, '/dashboards', 'POST', {...dashboard,
    widgets: [{...gadget, source: {...gadget.source, projectId: 'мусор'}}]}), 400, 'INVALID_INPUT');
  const projectPages = '/projects/' + f.main.id + '/pages';
  const page = {kind: 'page', title: 'Порядок ночной приёмки', display: 'embed',
    url: 'https://wiki.example.test/pages/viewpage.action?pageId=61922'};
  const item = await response<{id: string; version: number}>(await f.request(f.admin, projectPages, 'POST', page), 201);
  const {id} = await response<{id: string}>(await f.request(f.admin, '/dashboards', 'POST', {
    ...dashboard, widgets: [{...gadget, source: {...gadget.source, id: item.id}}],
  }), 201);
  const widgets = '/dashboards/' + id + '/widgets/';
  const path = widgets + gadget.id;
  const good = await response<{page: {url: string; title: string}}>(await f.request(f.viewer, path), 200);
  assert.equal(good.page.url, page.url);
  assert.equal(good.page.title, page.title);
  const hidden = await response(await f.request(f.outsider, path), 404);
  assert.deepEqual(hidden, await response(await f.request(f.outsider, widgets + randomUUID()), 404));
  const shared = await response(await f.request(f.outsider, '/dashboards/' + id + '/data'), 200);
  assert.doesNotMatch(JSON.stringify(shared), /wiki\.example|ночной приёмки|61922/);
  for (const actor of [f.viewer, f.outsider]) {
    const pdf = await f.request(actor, '/dashboards/' + id + '/export?format=pdf');
    assert.equal(pdf.status, 200, pdf.ok ? undefined : await pdf.text());
    assert.match(pdf.headers.get('content-type') ?? '', /^application\/pdf\b/);
    assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString('ascii'), '%PDF-');
  }
  await response(await f.request(f.admin, projectPages + '/' + item.id + '?version=' + item.version, 'DELETE'), 204);
  assert.deepEqual(await response(await f.request(f.viewer, path), 404), hidden);
});
