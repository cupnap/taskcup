import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {Issue, Page} from '@taskcup/shared';
import {tokenHash} from '../src/core';
import {issueFixture, rejected, response} from './issues-fixture';

test('Issue properties validate JSON size and keys, retain Unicode and paginate by cursor', async (t) => {
  const {base, request, member, viewer, list} = await issueFixture(t);
  const {key} = await response<Issue>(await request(member, list, 'POST', {title: 'Проверить документы склада'}), 201);
  const path = '/issues/' + key + '/properties';
  const values = [null, true, 1234.75, 'Морской терминал', ['транзит', null, false, 17], {status: 'готово'}];
  for (const [index, value] of values.entries()) {
    const property = 'реестр.' + index;
    const route = path + '/' + encodeURIComponent(property);
    assert.deepEqual(await response(await request(member, route, 'PUT', value), 201), {key: property, value});
    assert.deepEqual(await response(await request(viewer, route), 200), {key: property, value});
  }
  const first = await response<Page<{key: string}>>(await request(viewer, path + '?limit=2'), 200);
  const second = await response<Page<{key: string}>>(
    await request(viewer, path + '?limit=4&cursor=' + encodeURIComponent(first.nextCursor!)), 200,
  );
  assert.deepEqual([...first.items, ...second.items].map(({key: item}) => item), values.map((_, index) => 'реестр.' + index));
  assert.equal(second.nextCursor, null);
  const route = path + '/incoming';
  for (const value of [{name: '\u0000'}, ['\ud800'], {['\u0000']: 'название'}, {name: 'я'.repeat(16_384)}]) {
    await rejected(await request(member, route, 'PUT', value), 400, 'INVALID_INPUT');
  }
  const malformed = await fetch(base + route, {
    method: 'PUT',
    headers: {cookie: member.cookie, origin: 'http://taskcup.test', 'x-taskcup-request': '1', 'content-type': 'application/json'},
    body: '{"protocol":',
  });
  await rejected(malformed, 400, 'INVALID_INPUT');
  await rejected(await request(member, route, 'PUT'), 400, 'INVALID_INPUT');
  await rejected(await request(member, path + '/' + encodeURIComponent('щ'.repeat(128)), 'PUT', {}), 400, 'INVALID_INPUT');
});

test('issue properties serialize concurrent writes and disclose neither property keys nor values in history and outbox', async (t) => {
  const {base, db, request, admin, member, viewer, list, main} = await issueFixture(t);
  const {key, id} = await response<Issue>(await request(admin, list, 'POST', {title: 'Согласовать журнал приёмки'}), 201);
  const path = '/issues/' + key;
  const property = path + '/properties/' + encodeURIComponent('internal-contact@example.test');
  const value = {value: 'local-secret-example', nested: {empty: null}};
  const results = await Promise.all([request(admin, property, 'PUT', value), request(admin, property, 'PUT', value)]);
  assert.deepEqual(results.map(({status}) => status).sort(), [200, 201]);
  assert.deepEqual(await response(await request(viewer, property), 200), {key: 'internal-contact@example.test', value});
  const {secret} = await response<{secret: string}>(await request(admin, '/profile/tokens', 'POST', {
    name: 'Служебное чтение свойств', scopes: ['read'],
  }), 201);
  const credential = {authorization: 'Bearer ' + secret, 'content-type': 'application/json'};
  assert.deepEqual(await response(await fetch(base + property, {headers: credential}), 200),
    {key: 'internal-contact@example.test', value});
  await rejected(await fetch(base + property, {method: 'PUT', headers: credential, body: JSON.stringify(value)}),
    403, 'FORBIDDEN');
  const level = await response<{id: string}>(await request(admin, '/projects/' + main.id + '/permission-levels',
    'POST', {name: 'Только ответственные за склад', principals: ['role:admin']}), 201);
  await response(await request(admin, path + '/security', 'PUT', {levelId: level.id}), 204);
  const hidden = await response(await request(member, property), 404);
  assert.deepEqual(hidden, await response(await request(member, '/issues/SHIP-54321/properties/contact'), 404));
  await rejected(await request(member, property, 'DELETE'), 404, 'NOT_FOUND');
  await response(await request(admin, property, 'DELETE'), 204);
  const {rows} = await db.pool.query<{payload: unknown}>(
    "SELECT payload FROM outbox_events WHERE type='issue-extras.property.changed' AND payload->>'issueId'=$1", [id],
  );
  assert.deepEqual(rows.map(({payload}) => payload), Array.from({length: 2}, () => ({projectId: main.id, issueId: id})));
  const history = JSON.stringify(await response(await request(admin, path + '/history'), 200));
  assert.match(history, /entityProperty/);
  assert.doesNotMatch(history + JSON.stringify(rows), /internal-contact@example\.test|local-secret-example/);
});

test('project and user properties use project administration and self-or-system-admin access', async (t) => {
  const {db, request, admin, member, viewer, outsider, main} = await issueFixture(t);
  const propertyKey = randomUUID();
  const project = '/projects/' + main.id + '/properties/' + propertyKey;
  const value = {region: 'Севилья', zones: [1, 2]};
  await rejected(await request(member, project, 'PUT', value), 403, 'FORBIDDEN');
  await rejected(await request(outsider, project), 404, 'NOT_FOUND');
  await response(await request(admin, project, 'PUT', value), 201);
  assert.deepEqual(await response(await request(viewer, project), 200), {key: propertyKey, value});
  await response(await request(admin, project, 'DELETE'), 204);

  const user = '/users/' + member.id + '/properties/' + propertyKey;
  await rejected(await request(viewer, user), 403, 'FORBIDDEN');
  await rejected(await request(admin, user, 'PUT', value), 403, 'FORBIDDEN');
  await response(await request(member, user, 'PUT', value), 201);
  assert.deepEqual(await response(await request(member, user), 200), {key: propertyKey, value});
  await db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [admin.id]);
  assert.deepEqual(await response(await request(admin, user), 200), {key: propertyKey, value});
  await response(await request(admin, user, 'DELETE'), 204);
  await rejected(await request(admin, '/users/' + randomUUID() + '/properties/preferences'), 404, 'NOT_FOUND');
  await rejected(await request(admin, '/users/не-uuid/properties/preferences'), 400, 'INVALID_INPUT');
  const {rows} = await db.pool.query<{object_id: string; action: string}>(
    "SELECT object_id,action FROM audit_entries WHERE action LIKE 'issue-extras.%properties.%' ORDER BY action",
  );
  assert.deepEqual(rows, [
    ...Array.from({length: 2}, () => ({object_id: main.id, action: 'issue-extras.project-properties.edit'})),
    {object_id: member.id, action: 'issue-extras.user-properties.edit'},
    {object_id: member.id, action: 'issue-extras.user-properties.manage'},
  ]);
  assert.ok(!JSON.stringify(rows).includes(propertyKey));
});

test('app properties isolate plugin installations and require live installation credentials', async (t) => {
  const {base, db, request, admin, user} = await issueFixture(t);
  const route = '/plugins/properties/state';
  async function installation(key: string) {
    const service = await user('Приложение ' + key);
    await db.pool.query('UPDATE users SET service_account=true WHERE id=$1', [service.id]);
    const secret = 'trk_' + randomBytes(32).toString('base64url');
    const {rows: [credential]} = await db.pool.query<{id: string}>(
      `INSERT INTO api_tokens(owner_id,name,scopes,expires_at,token_hash)
       VALUES($1,'App credential',ARRAY['write'],now()+interval '1 day',$2) RETURNING id`,
      [service.id, tokenHash(secret)],
    );
    const id = randomUUID();
    await db.pool.query(
      'INSERT INTO plugin_installations(id,key,manifest,enabled,account_id,token_id) VALUES($1,$2,$3,true,$4,$5)',
      [id, key, {scopes: ['write']}, service.id, credential!.id],
    );
    const call = (method = 'GET', body?: unknown, path = route) => fetch(base + path, {
      method,
      headers: {authorization: 'Bearer ' + secret, 'content-type': 'application/json'},
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return {id, call, credentialId: credential!.id};
  }
  const first = await installation('shipping-routes');
  const second = await installation('stock-levels');
  await rejected(await request(admin, route), 403, 'FORBIDDEN');
  await response(await first.call('PUT', {label: 'Маршрут №12'}), 201);
  await rejected(await second.call(), 404, 'NOT_FOUND');
  await response(await second.call('PUT', 'Данные второго приложения'), 201);
  assert.deepEqual(await response(await first.call(), 200), {key: 'state', value: {label: 'Маршрут №12'}});
  await db.pool.query(`
    INSERT INTO app_properties(installation_id,key,value)
    SELECT $1,'route-'||n,to_jsonb(n) FROM generate_series(1,99) n`, [first.id]);
  await rejected(await first.call('PUT', {label: 'Лимит'}, '/plugins/properties/overflow'), 409, 'APP_PROPERTY_LIMIT');
  await response(await first.call('PUT', {label: 'Маршрут №12'}), 200);
  const lock = await db.pool.connect();
  let pending: Promise<Response>;
  try {
    await lock.query('BEGIN');
    await lock.query('SELECT id FROM plugin_installations WHERE id=$1 FOR UPDATE', [first.id]);
    pending = first.call('PUT', 'Не должно сохраниться после отзыва');
    const deadline = performance.now() + 3_000;
    let waiting = false;
    while (!waiting && performance.now() < deadline) {
      const {rowCount} = await db.pool.query(
        `SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'
         AND query='SELECT id FROM plugin_installations WHERE id=$1 FOR UPDATE'`,
      );
      waiting = !!rowCount;
      if (!waiting) await delay(10);
    }
    assert.ok(waiting, 'the authenticated request is waiting for the installation lock');
    await lock.query('UPDATE api_tokens SET revoked_at=now() WHERE id=$1', [first.credentialId]);
    await lock.query('COMMIT');
  } catch (error) {
    await lock.query('ROLLBACK');
    throw error;
  } finally {
    lock.release();
  }
  await rejected(await pending, 401, 'UNAUTHENTICATED');
  await rejected(await first.call('DELETE'), 401, 'UNAUTHENTICATED');
  const {rows: [preserved]} = await db.pool.query<{value: unknown}>(
    'SELECT value FROM app_properties WHERE installation_id=$1 AND key=$2', [first.id, 'state'],
  );
  assert.deepEqual(preserved?.value, {label: 'Маршрут №12'});
  assert.deepEqual(await response(await second.call(), 200), {key: 'state', value: 'Данные второго приложения'});
});

test('Remote links preserve nested fields and reconcile concurrent writes by global ID', async (t) => {
  const {db, request, admin, member, viewer, list} = await issueFixture(t);
  const issue = await response<Issue>(await request(member, list, 'POST', {title: 'Проверить теплицу после заморозков'}), 201);
  const other = await response<Issue>(await request(member, list, 'POST', {title: 'Проверить датчики орошения'}), 201);
  const path = '/issues/' + issue.key + '/remote-links';
  const otherPath = '/issues/' + other.key + '/remote-links';
  const fixture = {
    application: {name: 'Greenhouse logbook', type: 'test.greenhouse.logbook'},
    globalId: 'greenhouse:west-bench:survey-804',
    relationship: 'records observations for',
    object: {
      icon: {title: 'Canopy survey', url16x16: 'https://garden.example.test/assets/canopy.png'},
      status: {icon: {link: 'https://garden.example.test/surveys/804#signed', title: 'Review signed',
        url16x16: 'https://garden.example.test/assets/signed.png'}, resolved: true},
      summary: 'Leaf temperature readings from the west bench', title: 'Canopy survey 804', url: 'https://garden.example.test/surveys/804',
    },
  };
  const calls = await Promise.all([request(member, path, 'POST', fixture), request(member, path, 'POST', fixture)]);
  assert.deepEqual(calls.map(({status}) => status).sort(), [200, 201]);
  const links = await Promise.all(calls.map((res) => response<{id: string}>(res, res.status)));
  assert.equal(links[0]!.id, links[1]!.id);
  const linkId = links[0]!.id;
  const byId = path + '/' + linkId;
  assert.deepEqual(await response(await request(viewer, byId), 200), {...fixture, id: linkId});
  await rejected(await request(viewer, otherPath + '/' + linkId), 404, 'NOT_FOUND');
  await rejected(await request(member, byId, 'PUT', {...fixture, object: {...fixture.object, status: {resolved: 'yes'}}}), 400, 'INVALID_INPUT');
  await rejected(await request(member, path, 'POST', {...fixture, object: {...fixture.object, url: 'https://user:pass@example.test'}}), 400, 'INVALID_INPUT');
  await rejected(await request(member, path + '/broken-id'), 400, 'INVALID_INPUT');

  const otherLink = {
    globalId: 'warehouse-shipment-602', application: null, relationship: null,
    object: {url: 'https://warehouse.example.test', title: 'Накладная №602', icon: null,
      summary: '', status: {resolved: false, icon: null}},
  };
  const second = await response<{id: string}>(await request(member, path, 'POST', otherLink), 201);
  assert.deepEqual(await response(await request(viewer, path + '/' + second.id), 200), {...otherLink, id: second.id});
  await rejected(await request(member, path + '/' + second.id, 'PUT', fixture), 409, 'CONFLICT');
  const replacement = {globalId: fixture.globalId, object: {title: 'Замеры вынесены в журнал', url: fixture.object.url}};
  await response(await request(member, byId, 'PUT', replacement), 204);
  assert.deepEqual(await response(await request(viewer, byId), 200), {...replacement, id: linkId});
  const page = await response<Page<{id: string}>>(await request(viewer, path + '?limit=1'), 200);
  const next = await response<Page<{id: string}>>(await request(viewer, path + '?limit=1&cursor=' + encodeURIComponent(page.nextCursor!)), 200);
  assert.deepEqual([...page.items, ...next.items].map(({id}) => id).sort(), [linkId, second.id].sort());
  await response(await request(admin, byId, 'DELETE'), 204);
  await rejected(await request(viewer, byId), 404, 'NOT_FOUND');
  const {rows} = await db.pool.query(
    "SELECT payload FROM outbox_events WHERE type='issue-extras.remote-link.changed' AND payload->>'linkId'=$1 ORDER BY position",
    [linkId],
  );
  assert.deepEqual(rows.map(({payload}) => payload.operation), ['created', 'updated', 'deleted']);
  assert.doesNotMatch(JSON.stringify(rows), /Greenhouse logbook|garden\.example\.test|Замеры/);
});
