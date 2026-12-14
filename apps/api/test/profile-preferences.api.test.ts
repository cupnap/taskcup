import assert from 'node:assert/strict';
import {test} from 'node:test';
import {io, type Socket} from 'socket.io-client';
import type {ProjectClientEvents, ProjectServerEvents} from '@taskcup/shared';
import {issueToolClient} from './mcp-issues-client';
import {issueFixture, rejected, response, type IssueTestUser} from './issues-fixture';

type Profile = {name: string; theme: string; language: string; keyboardShortcuts: boolean; increasedContrast: boolean};
type Schema = Record<string, any>;

test('keyboard and contrast preferences live in the server profile and follow the person to another device', async t => {
  const f = await issueFixture(t);
  const initial = await response<Profile>(await f.request(f.member, '/profile'), 200);
  assert.equal(initial.keyboardShortcuts, true);
  assert.equal(initial.increasedContrast, false);

  const changed = await response<Profile>(await f.request(f.member, '/profile', 'PATCH', {keyboardShortcuts: false, increasedContrast: true}), 200);
  assert.deepEqual([changed.keyboardShortcuts, changed.increasedContrast], [false, true]);
  assert.deepEqual([changed.name, changed.theme, changed.language], [initial.name, initial.theme, initial.language]);

  const {secret} = await response<{secret: string}>(await f.request(f.member, '/profile/tokens', 'POST', {name: 'Ноутбук склада', scopes: ['read']}), 201);
  const elsewhere = await response<Profile>(await fetch(f.base + '/profile', {headers: {authorization: 'Bearer ' + secret}}), 200);
  assert.deepEqual([elsewhere.keyboardShortcuts, elsewhere.increasedContrast], [false, true]);

  const form = await response<Profile>(await f.request(f.member, '/profile', 'PATCH', {name: 'Ведущий Цветных Карандашей', theme: 'dark', language: 'en'}), 200);
  assert.deepEqual([form.keyboardShortcuts, form.increasedContrast, form.theme], [false, true, 'dark']);

  const neighbour = await response<Profile>(await f.request(f.viewer, '/profile'), 200);
  assert.deepEqual([neighbour.keyboardShortcuts, neighbour.increasedContrast], [true, false]);

  for (const body of [{}, {keyboardShortcuts: 'нет'}, {increasedContrast: null}, {keyboardShortcuts: false, contrast: 'more'}, {theme: 'sepia'}, []]) {
    const rejected = await f.request(f.member, '/profile', 'PATCH', body);
    assert.equal(rejected.status, 400, JSON.stringify(body));
  }
  const kept = await response<Profile>(await f.request(f.member, '/profile'), 200);
  assert.deepEqual([kept.keyboardShortcuts, kept.increasedContrast, kept.name], [false, true, 'Ведущий Цветных Карандашей']);
});

test('MCP reads and changes the caller preferences with the profile rules and token scopes', async t => {
  const f = await issueFixture(t);
  const writer = await issueToolClient(f, f.member);
  const reader = await issueToolClient(f, f.member, ['read']);
  const read = await reader<Profile>('getMyPreferences', {});
  assert.deepEqual([read.keyboardShortcuts, read.increasedContrast], [true, false]);
  const edited = await writer<Profile>('editMyPreferences', {keyboardShortcuts: false, increasedContrast: true});
  assert.deepEqual([edited.keyboardShortcuts, edited.increasedContrast], [false, true]);
  const rest = await response<Profile>(await f.request(f.member, '/profile'), 200);
  assert.deepEqual([rest.keyboardShortcuts, rest.increasedContrast], [false, true]);
  await reader('editMyPreferences', {keyboardShortcuts: true}, 'insufficient_scope');
  for (const input of [{}, {keyboardShortcuts: 'да'}, {name: 'Подмена имени'}])
    assert.equal((await writer<{status: number}>('editMyPreferences', input, false)).status, 400);
  const other = await response<Profile>(await f.request(f.viewer, '/profile'), 200);
  assert.deepEqual([other.keyboardShortcuts, other.increasedContrast], [true, false]);
});

test('legacy preference import applies only to unset fields and explicit writes win during import', async t => {
  const f = await issueFixture(t);
  const update = (person: IssueTestUser, body: unknown) => f.request(person, '/profile', 'PATCH', body);
  const values = ({keyboardShortcuts, increasedContrast}: Profile) => [keyboardShortcuts, increasedContrast];
  const legacy = {legacyKeyboardPreferences: {keyboardShortcuts: false, increasedContrast: true}};

  await response(await update(f.member, {keyboardShortcuts: false}), 200);
  await response(await update(f.member, {keyboardShortcuts: true}), 200);
  assert.deepEqual(values(await response<Profile>(await update(f.member, legacy), 200)), [true, true]);
  await response(await update(f.member, {increasedContrast: false}), 200);
  assert.deepEqual(values(await response<Profile>(await update(f.member, legacy), 200)), [true, false]);

  const firstDevice = await f.user('Лидия Соколова');
  const secondDevice = await f.user('Ирина Петрова');
  const explicit = {keyboardShortcuts: true, increasedContrast: false};
  await Promise.all([
    update(firstDevice, explicit).then(result => response(result, 200)),
    update(firstDevice, legacy).then(result => response(result, 200)),
    update(secondDevice, legacy).then(result => response(result, 200)),
    update(secondDevice, explicit).then(result => response(result, 200)),
  ]);
  for (const person of [firstDevice, secondDevice])
    assert.deepEqual(values(await response<Profile>(await f.request(person, '/profile'), 200)), [true, false]);

  for (const body of [
    {legacyKeyboardPreferences: {}},
    {legacyKeyboardPreferences: {increasedContrast: 'да'}},
    {legacyKeyboardPreferences: {keyboardShortcuts: true}},
    {...legacy, increasedContrast: false},
    {legacyKeyboardPreferences: {...legacy.legacyKeyboardPreferences, userId: f.member.id}},
  ]) await rejected(await update(f.viewer, body), 400, 'INVALID_INPUT');
  assert.deepEqual(values(await response<Profile>(await f.request(f.viewer, '/profile'), 200)), [true, false]);
});

test('preference changes invalidate only the account’s open sessions and carry no profile data', async t => {
  const f = await issueFixture(t);
  const client = (person: IssueTestUser): Socket<ProjectServerEvents, ProjectClientEvents> => io(new URL(f.base).origin, {
    transports: ['websocket'], reconnection: false, timeout: 5000,
    extraHeaders: {cookie: person.cookie, origin: 'http://taskcup.test'},
  });
  const first = client(f.member);
  const second = client(f.member);
  const outsider = client(f.outsider);
  const sockets = [first, second, outsider];
  try {
    await Promise.all(sockets.map(socket => new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('connect_error', reject);
    })));
    for (const socket of sockets)
      assert.deepEqual(await socket.timeout(3000).emitWithAck('user.subscribe'), {ok: true});
    const wait = (socket: typeof first) => new Promise<unknown[]>((resolve, reject) => {
      const deadline = setTimeout(() => reject(Error('Open session missed the preference invalidation')), 5000);
      socket.once('identity.preferences.changed', (...args) => {
        clearTimeout(deadline);
        resolve(args);
      });
    });
    const foreign: unknown[][] = [];
    outsider.on('identity.preferences.changed', (...args) => foreign.push(args));
    const [firstPayload, secondPayload] = await Promise.all([
      wait(first), wait(second),
      f.request(f.member, '/profile', 'PATCH', {keyboardShortcuts: false, increasedContrast: true})
        .then(result => response(result, 200)),
    ]);
    assert.deepEqual([firstPayload, secondPayload], [[], []]);
    // The next invalidation marks delivery through the preceding commit for this outsider socket.
    await Promise.all([
      wait(outsider),
      f.request(f.outsider, '/profile', 'PATCH', {increasedContrast: true}).then(result => response(result, 200)),
    ]);
    assert.deepEqual(foreign, [[]]);
  } finally {
    for (const socket of sockets) socket.disconnect();
  }
});

test('OpenAPI documents the profile preferences in the response and the partial update body', async t => {
  const f = await issueFixture(t);
  const spec = await response<Schema>(await fetch(f.base + '/openapi.json'), 200);
  const resolve = (schema: Schema): Schema => schema.$ref ? resolve(spec.components.schemas[schema.$ref.split('/').at(-1)]) : schema;
  const patch = resolve(spec.paths['/profile'].patch.requestBody.content['application/json'].schema);
  assert.equal(patch.properties.keyboardShortcuts.type, 'boolean');
  assert.equal(patch.properties.increasedContrast.type, 'boolean');
  assert.deepEqual(patch.required ?? [], []);
  const legacy = resolve(patch.properties.legacyKeyboardPreferences);
  assert.ok(legacy.properties.keyboardShortcuts);
  assert.ok(legacy.properties.increasedContrast);
  const own = resolve(spec.paths['/profile'].get.responses['200'].content['application/json'].schema);
  assert.ok(own.required.includes('keyboardShortcuts'));
  assert.ok(own.required.includes('increasedContrast'));
});
