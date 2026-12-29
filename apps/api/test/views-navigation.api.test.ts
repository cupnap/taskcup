import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {sidebarSectionSchema, type Board, type Dashboard, type NavigationEntry, type QuerySavedFilter} from '@taskcup/shared';
import {AccessService} from '../src/core';
import {ViewNavigation} from '../src/modules/views';
import {issueFixture, rejected, response} from './issues-fixture';

test('navigation preferences persist per person and recheck grants for recent and starred resources', async t => {
  const f = await issueFixture(t);
  const endpoint = '/views/navigation';
  const dashboard = await response<Dashboard>(await f.request(f.admin, '/dashboards', 'POST', {
    name: 'Дежурства службы доставки', columns: 1, widgets: [], share: {kind: 'project', id: f.main.id},
  }), 201);
  const project = {kind: 'project', id: f.main.id};
  const target = {kind: 'dashboard', id: dashboard.id};
  const star = endpoint + '/dashboard/' + dashboard.id + '/starred';
  await rejected(await f.request(f.outsider, star, 'PUT', {starred: true}), 404, 'NOT_FOUND');
  await rejected(await f.request(f.viewer, endpoint + '/dashboard/' + randomUUID() + '/starred', 'PUT', {starred: true}), 404, 'NOT_FOUND');
  await rejected(await f.request(f.viewer, star, 'PUT', {starred: 'да'}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, endpoint + '/visits', 'POST', {targets: []}), 400, 'INVALID_INPUT');
  await Promise.all([
    f.request(f.viewer, endpoint + '/visits', 'POST', {targets: [project, target, target]}).then(r => response(r, 204)),
    f.request(f.viewer, star, 'PUT', {starred: true}).then(r => response(r, 204)),
  ]);
  const list = async (mode: string, actor = f.viewer) =>
    (await response<{items: NavigationEntry[]}>(await f.request(actor, endpoint + '?mode=' + mode), 200)).items;
  assert.deepEqual((await list('recent')).map(({id}) => id).sort(), [dashboard.id, f.main.id].sort());
  assert.deepEqual((await list('starred')).map(({name}) => name), [dashboard.name]);
  assert.deepEqual(await list('recent', f.admin), []);
  await response(await f.request(f.admin, '/dashboards/' + dashboard.id, 'PATCH', {version: 1, share: {kind: 'private'}}), 200);
  assert.deepEqual(await list('starred'), []);
  assert.deepEqual((await list('recent')).map(({id}) => id), [f.main.id]);
  await response(await f.request(f.viewer, '/views/sidebar', 'PUT', {sections: ['projects', 'starred']}), 200);
  assert.deepEqual(await response(await f.request(f.viewer, '/views/sidebar'), 200), {sections: ['projects', 'starred']});
  assert.deepEqual(await response(await f.request(f.admin, '/views/sidebar'), 200), {sections: sidebarSectionSchema.options});
  await rejected(await f.request(f.viewer, '/views/sidebar', 'PUT', {sections: ['recent', 'recent']}), 400, 'INVALID_INPUT');
  const projectSections = {sections: ['', 'code', 'plugins/3f0c/board.tab']};
  assert.deepEqual(await response(await f.request(f.viewer, '/views/project-sections'), 200), {sections: null});
  assert.deepEqual(await response(await f.request(f.viewer, '/views/project-sections', 'PUT', projectSections), 200), projectSections);
  assert.deepEqual(await response(await f.request(f.viewer, '/views/project-sections'), 200), projectSections);
  assert.deepEqual(await response(await f.request(f.admin, '/views/project-sections'), 200), {sections: null});
  for (const sections of [['code', 'code'], ['../admin'], ['https://example.test']])
    await rejected(await f.request(f.viewer, '/views/project-sections', 'PUT', {sections}), 400, 'INVALID_INPUT');
});

test('existing filter favorites appear in the navigation and use the same preference', async t => {
  const f = await issueFixture(t);
  const filter = await response<QuerySavedFilter>(await f.request(f.admin, '/query/filters', 'POST', {
    name: 'Новые поставки', q: 'project = SHIP',
  }), 201);
  await response(await f.request(f.admin, '/query/filters/' + filter.id, 'PATCH', {favorite: true}), 200);
  const starred = '/views/navigation?mode=starred';
  const list = async () => (await response<{items: NavigationEntry[]}>(await f.request(f.admin, starred), 200)).items;
  assert.deepEqual((await list()).map(({id}) => id), [filter.id]);
  await response(await f.request(f.admin, '/views/navigation/filter/' + filter.id + '/starred', 'PUT', {starred: false}), 204);
  assert.deepEqual(await list(), []);
  const current = await response<QuerySavedFilter>(await f.request(f.admin, '/query/filters/' + filter.id), 200);
  assert.equal(current.favorite, false);
});

test('project and board stars require the same scope as their workspaces', async t => {
  const f = await issueFixture(t);
  const board = await response<Board>(await f.request(f.admin, '/projects/' + f.main.id + '/boards', 'POST', {
    name: 'График выездных проверок', kind: 'scrum',
  }), 201);
  const base = '/views/navigation/';
  for (const path of ['project/' + f.main.id, 'board/' + board.id]) {
    await rejected(await f.request(f.outsider, base + path), 404, 'NOT_FOUND');
    await response(await f.request(f.viewer, base + path + '/starred', 'PUT', {starred: true}), 204);
    assert.equal((await response<NavigationEntry>(await f.request(f.viewer, base + path), 200)).starred, true);
  }
  const first = await response<{items: NavigationEntry[]; nextCursor: string}>(await f.request(f.viewer,
    base.slice(0, -1) + '?mode=starred&limit=1'), 200);
  const next = await response<{items: NavigationEntry[]}>(await f.request(f.viewer,
    base.slice(0, -1) + '?' + new URLSearchParams({mode: 'starred', limit: '1', cursor: first.nextCursor})), 200);
  assert.deepEqual(new Set([...first.items, ...next.items].map(item => item.id)), new Set([f.main.id, board.id]));
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [f.main.id, f.viewer.id]);
  const lost = await response<{items: NavigationEntry[]}>(await f.request(f.viewer, base.slice(0, -1) + '?mode=starred'), 200);
  assert.deepEqual(lost.items, []);
});

test('the plan favorite integration lists only plans returned by the registered visibility source', async t => {
  const f = await issueFixture(t);
  const path = '/views/navigation/plan/' + f.main.id;
  await rejected(await f.request(f.viewer, path), 404, 'NOT_FOUND');
  const access = f.app.get(AccessService);
  const stop = f.app.get(ViewNavigation).registerPlanSource(actor => {
    const readable = access.accessibleProjects(actor, 'project.view', 'read');
    return {
      sql: `SELECT p.id,p.name FROM (${readable.sql}) allowed JOIN projects p USING (id)
        WHERE p.id=$${readable.values.length + 1}`,
      values: [...readable.values, f.main.id],
    };
  });
  t.after(stop);
  await rejected(await f.request(f.outsider, path + '/starred', 'PUT', {starred: true}), 404, 'NOT_FOUND');
  await rejected(await f.request(f.viewer, path + '/starred', 'PUT', {starred: 'да'}), 400, 'INVALID_INPUT');
  await response(await f.request(f.viewer, path + '/starred', 'PUT', {starred: true}), 204);
  const list = async () => (await response<{items: NavigationEntry[]}>(await f.request(f.viewer,
    '/views/navigation?mode=starred'), 200)).items;
  assert.deepEqual((await list()).map(entry => [entry.kind, entry.id, entry.starred]), [['plan', f.main.id, true]]);
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [f.main.id, f.viewer.id]);
  assert.deepEqual(await list(), []);
  await rejected(await f.request(f.viewer, path), 404, 'NOT_FOUND');
});
