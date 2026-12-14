import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {io} from 'socket.io-client';
import type {DeliveredEvent, Issue, IssueHistory, Page} from '@taskcup/shared';
import {QueryService} from '../src/modules/query';
import {createIssue, deliveries, subscribe, until, webhookPath, webhookReceiver, webhookIssueId, withWebhookEnv} from './fixtures/webhooks';
import {waitForIssueConfigMigration} from './fixtures/issue-config-migration';
import {issueFixture, rejected, response} from './issues-fixture';

type Link = {id: string; type: string; label?: string; issue: {id: string}};
type Direction = {key: string; label: string};
type LinkType = {id: string; outwardKey: string; inwardKey: string};
const path = (key: string) => '/issues/' + key + '/links';
const adminPath = '/admin/issue-config/link-types';

test('the seeded clone type links both directions and keeps one copy after concurrent submissions', async (t) => {
  const f = await issueFixture(t);
  const original = await createIssue(f, 'Опись груза для центрального склада');
  const duplicate = await createIssue(f, 'Копия описи для перевозчика');
  const results = await Promise.all([
    f.request(f.member, path(duplicate.key), 'POST', {targetKey: original.key, type: 'clones'}),
    f.request(f.member, path(original.key), 'POST', {targetKey: duplicate.key, type: 'clonedBy'}),
  ]);
  assert.deepEqual(results.map(result => result.status).sort(), [201, 409]);
  const list = await response<Page<Link>>(await f.request(f.viewer, path(original.key)), 200);
  assert.deepEqual(list.items.map(({type, issue}) => [type, issue.id]), [['clonedBy', duplicate.id]]);
  const directions = await response<Page<Direction>>(await f.request(f.member, path(original.key) + '/types'), 200);
  assert.ok(directions.items.some(({key}) => key === 'clones'));
  assert.ok(directions.items.some(({key}) => key === 'clonedBy'));
  const hidden = await f.request(f.outsider, path(original.key) + '/types');
  const missing = await f.request(f.outsider, path('SHIP-209834') + '/types');
  assert.equal(hidden.status, 404);
  assert.equal(missing.status, 404);
  assert.deepEqual(await hidden.json(), await missing.json());
});

test('a custom link uses configured labels, survives edits in historical changes and rejects malformed IDs', async (t) => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const one = await createIssue(f, 'Рейс из Екатеринбурга');
  const two = await createIssue(f, 'Принять контейнеры № 35472 и 35473');
  const input = {name: 'Маршрут поставки', outward: 'Предшествует приёмке', inward: 'Следует за отправкой'};
  const type = await response<LinkType>(await f.request(f.admin, adminPath, 'POST', input), 201);
  const userOptions = await response<Page<Direction>>(await f.request(f.viewer, path(one.key) + '/types'), 200);
  assert.ok(userOptions.items.some(choice => choice.key === type.inwardKey && choice.label === input.inward));
  const write = {targetKey: two.key, type: type.outwardKey};
  await rejected(await f.request(f.viewer, path(one.key), 'POST', write), 403, 'FORBIDDEN');
  await rejected(await f.request(f.member, path(one.key), 'POST', {...write, type: randomUUID()}), 404, 'NOT_FOUND');
  await rejected(await f.request(f.member, path(one.key), 'POST', {...write, type: '\u0000'}), 400, 'INVALID_INPUT');
  const link = await response<Link>(await f.request(f.member, path(one.key), 'POST', write), 201);
  assert.equal(link.label, input.outward);
  const reverse = await response<Page<Link>>(await f.request(f.viewer, path(two.key)), 200);
  assert.deepEqual(reverse.items.map(({type, label, issue}) => [type, label, issue.id]),
    [[type.inwardKey, input.inward, one.id]]);
  await response(await f.request(f.admin, adminPath + '/' + type.id, 'PATCH',
    {...input, outward: 'Отправляется перед приёмкой', version: 1}), 200);
  const newLabel = await response<Page<Link>>(await f.request(f.viewer, path(one.key)), 200);
  assert.equal(newLabel.items[0]?.label, 'Отправляется перед приёмкой');
  await response(await f.request(f.member, path(two.key) + '/' + link.id, 'DELETE'), 204);
  const history = await response<Page<IssueHistory>>(await f.request(f.viewer, '/issues/' + one.key + '/history'), 200);
  assert.deepEqual(history.items.map(({before, after}) => [before, after]), [
    [{kind: type.outwardKey, key: two.key, label: 'Отправляется перед приёмкой'}, null],
    [null, {kind: type.outwardKey, key: two.key, label: input.outward}],
  ]);
  const [retire, create] = await Promise.all([
    f.request(f.admin, adminPath + '/' + type.id, 'DELETE'),
    f.request(f.member, path(one.key), 'POST', write),
  ]);
  if (retire.status === 204) await rejected(create, 404, 'NOT_FOUND');
  else {
    await rejected(retire, 409, 'ISSUE_CONFIG_IN_USE');
    await response<Link>(create, 201);
  }
});

test('TQL issueLinkType resolves names and directions, sorts and hides inaccessible counterparts', async (t) => {
  const f = await issueFixture(t);
  const another = await f.project('PORT', f.admin);
  const secret = await f.project('VAULT', f.admin);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')", [another.id, f.viewer.id]);
  const one = await createIssue(f, 'Проверить упаковку');
  const two = await response<Issue>(await f.request(f.admin, '/projects/' + another.id + '/issues', 'POST',
    {title: 'Проверить пломбы на терминале'}), 201);
  const three = await createIssue(f, 'Ожидает учёта');
  const hidden = await response<Issue>(await f.request(f.admin, '/projects/' + secret.id + '/issues', 'POST',
    {title: 'Закрытый маршрут'}), 201);
  await response(await f.request(f.admin, path(one.key), 'POST', {targetKey: two.key, type: 'blocks'}), 201);
  await response(await f.request(f.admin, path(three.key), 'POST', {targetKey: hidden.key, type: 'blocks'}), 201);
  const search = (q: string) => f.request(f.viewer, '/query/search?' + new URLSearchParams({q}));
  for (const [q, expected] of [
    ['issueLinkType = "Блокировка" ORDER BY issueLinkType DESC', [two.key, one.key]],
    ['issueLinkType IN (blockedBy)', [two.key]],
    ['issueLinkType = "Is blocked by"', [two.key]],
    ['issueLinkType = "блокирует"', [one.key]],
    ['issueLinkType != blocks ORDER BY key', [two.key, three.key]],
    ['project = SHIP ORDER BY issueLinkType', [one.key, three.key]],
  ] as const) {
    const result = await response<Page<Issue>>(await search(q), 200);
    assert.deepEqual(result.items.map(({key}) => key), expected, q);
  }
  await rejected(await search('issueLinkType = "Несуществующая связь"'), 400, 'TQL_INVALID');
  await rejected(await search('issueLinkType ~ blocks'), 400, 'TQL_INVALID');
  const options = await response<{values: string[]}>(await f.request(f.viewer,
    '/query/suggestions?' + new URLSearchParams({field: 'issueLinkType', prefix: 'Блок'})), 200);
  assert.deepEqual(new Set(options.values), new Set(['Блокировка', 'Блокирует', 'Блокируется']));

  const actor = {id: f.viewer.id, sysadmin: false, sessionId: ''};
  const query = f.app.get(QueryService);
  const matches = await query.boardFilterSnapshot(actor, f.main.id, ['issueLinkType = blocks'],
    async (client, bindRows) => {
      const values: unknown[] = [];
      const sql = bindRows((value) => '$' + values.push(value));
      return (await client.query<{id: string}>('SELECT id FROM (' + sql + ') matched', values)).rows;
    });
  assert.deepEqual(matches, [{id: one.id}]);

  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const archive = await response<LinkType>(await f.request(f.admin, adminPath, 'POST', {
    name: 'Архивирование', outward: 'Архивирует', inward: 'Архивируется',
  }), 201);
  await response(await f.request(f.admin, path(two.key), 'POST', {targetKey: three.key, type: archive.outwardKey}), 201);
  const sorted = await response<Page<Issue>>(await search('issueLinkType = "Блокировка" ORDER BY issueLinkType'), 200);
  assert.deepEqual(sorted.items.map(({key}) => key), [two.key, one.key],
    'Sort uses all authorized links, including the earlier label from a nonmatching type');

  // A project-wide denial still allows an individual issue when the
  // configured author principal grants visibility in that project.
  const {rows: [scheme]} = await f.db.pool.query<{id: string}>(
    "INSERT INTO permission_schemes(name) VALUES('Чтение своих рейсов') RETURNING id",
  );
  await f.db.pool.query(`INSERT INTO permission_rules(scheme_id,action,principals)
    SELECT $2,action,CASE WHEN action='issue.view' THEN ARRAY['role:admin','author'] ELSE principals END
    FROM permission_rules WHERE scheme_id=(SELECT permission_scheme_id FROM projects WHERE id=$1)`, [secret.id, scheme!.id]);
  await f.db.pool.query('UPDATE projects SET permission_scheme_id=$2 WHERE id=$1', [secret.id, scheme!.id]);
  await f.db.pool.query('UPDATE issues SET author_id=$2 WHERE id=$1', [hidden.id, f.viewer.id]);
  const linked = async () => (await response<Page<Issue>>(
    await search('project = SHIP AND issueLinkType = blocks ORDER BY rank'), 200,
  )).items.map(({key}) => key);
  assert.deepEqual(await linked(), [one.key, three.key]);

  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + secret.id + '/permission-levels', 'POST', {
    name: 'Закрытые перевозки', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, '/issues/' + hidden.key + '/security','PUT',{levelId: level.id}), 204);
  assert.deepEqual(await linked(), [one.key]);
  await response(await f.request(f.admin, '/issues/' + hidden.key + '/security','PUT',{levelId: null}), 204);
  assert.deepEqual(await linked(), [one.key, three.key]);
  await response(await f.request(f.admin, '/issues/' + hidden.key,'DELETE'), 204);
  assert.deepEqual(await linked(), [one.key]);

  const protectedPeer = await response<{id: string}>(await f.request(f.admin,
    '/projects/' + another.id + '/permission-levels', 'POST', {
      name: 'Акты службы безопасности', principals: ['role:admin'],
    }), 201);
  await response(await f.request(f.admin, '/issues/' + two.key + '/security', 'PUT', {levelId: protectedPeer.id}), 204);
  assert.deepEqual(await linked(), [], 'a project-wide viewer still needs the target issue’s security level');
  await response(await f.request(f.admin, '/issues/' + two.key + '/security', 'PUT', {levelId: null}), 204);
  assert.deepEqual(await linked(), [one.key]);
});

test('a link webhook and its journal omit a counterpart hidden from the delivery actor', async (t) => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const bot = await response<{id: string}>(await f.request(f.admin, '/service-accounts', 'POST',
    {name: 'Проверка доступности связей'}), 201);
  await response(await f.request(f.admin, '/projects/' + f.main.id + '/members', 'POST',
    {userId: bot.id, role: 'viewer'}), 201);
  const receiver = await webhookReceiver(t, ({reply}) => {reply.writeHead(204).end();});
  const visible = await createIssue(f, 'Проверить реестр заявок');
  const another = await createIssue(f, 'Согласовать расписание отправлений');
  const restricted = await f.project('VAULT', f.admin);
  const hidden = await response<Issue>(await f.request(f.admin, '/projects/' + restricted.id + '/issues', 'POST',
    {title: 'Внутреннее согласование акта'}), 201);
  const hook = await subscribe(f, receiver.url, {
    events: ['issue.link.added', 'issue.link.deleted'],
    actorId: bot.id,
  });
  const socket = io(new URL(f.base).origin, {
    transports: ['websocket'], reconnection: false, autoConnect: false, timeout: 2000,
    extraHeaders: {cookie: f.viewer.cookie, origin: 'http://taskcup.test'},
  });
  t.after(() => {socket.disconnect();});
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('connect_error', reject);
    socket.connect();
  });
  assert.deepEqual(await socket.timeout(2000).emitWithAck('project.subscribe', {projectId: f.main.id}), {ok: true});
  const events: DeliveredEvent[] = [];
  socket.on('project.event', (event: DeliveredEvent) => {if (event.type === 'issue.link.added') events.push(event);});
  const post = (targetKey: string) => f.request(f.admin, path(visible.key), 'POST', {type: 'relates', targetKey});
  await response(await post(hidden.key), 201);
  const link = await response<Link>(await post(another.key), 201);
  const jobs = await until(async () => {
    const rows = await deliveries(f, hook.id);
    return rows.length === 2 && rows.every(row => ['skipped','delivered'].includes(row.status)) ? rows : undefined;
  }, 'link webhooks terminal');
  assert.deepEqual(jobs.map(row => row.status), ['skipped', 'delivered']);
  assert.deepEqual(receiver.requests.map(request => request.body.objects.map(webhookIssueId).sort()),
    [[visible.id, another.id].sort()]);
  await until(() => events.length === 2 ? events : undefined, 'two visible link event sides');
  assert.deepEqual(events.map(event => event.payload).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    [visible, another].map(issue => ({projectId: f.main.id, issueId: issue.id}))
      .sort((a, b) => a.issueId.localeCompare(b.issueId)));
  const journal = await response<Page<{id: string}>>(await f.request(f.admin, webhookPath(f) + '/' + hook.id + '/deliveries'), 200);
  assert.deepEqual(journal.items.map(({id}) => id), [jobs[1]!.id]);
  await response(await f.request(f.admin, path(visible.key) + '/' + link.id, 'DELETE'), 204);
  await until(() => receiver.requests.find(request => String(request.body.event) === 'issue.link.deleted'), 'deletion delivered');

  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST',
    {name: 'Угольный терминал', principals: ['user:' + f.admin.id]}), 201);
  await response(await f.request(f.admin, '/issues/' + another.key + '/security', 'PUT', {levelId: level.id}), 204);
  const delivery = webhookPath(f) + '/' + hook.id + '/deliveries/' + jobs[1]!.id;
  await rejected(await f.request(f.admin, delivery), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, delivery + '/retry', 'POST', {}), 404, 'NOT_FOUND');
});

test('retiring a used link type remaps or removes relationships durably without exposing hidden counterparts', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const privateProject = await f.project('CARGO', f.admin);
  const first = await createIssue(f, 'Свести позиции двух накладных');
  const second = await createIssue(f, 'Сверить пломбы поставщика');
  const hidden = await response<Issue>(await f.request(f.admin, '/projects/' + privateProject.id + '/issues', 'POST',
    {title: 'Приёмка исключительного контракта'}), 201);
  const custom = await response<LinkType>(await f.request(f.admin, adminPath, 'POST', {
    name: 'Сверка', outward: 'Сверяется с', inward: 'Основание для сверки',
  }), 201);
  const seeded = (await response<Page<LinkType>>(await f.request(f.admin, adminPath), 200)).items;
  const related = seeded.find(type => type.outwardKey === 'relates')!;
  const link = async (source: Issue, target: Issue, type: string) =>
    response<Link>(await f.request(f.admin, path(source.key), 'POST', {targetKey: target.key, type}), 201);
  const existing = await link(first, second, 'relates');
  await link(first, second, custom.outwardKey);
  await link(second, first, custom.outwardKey);
  await link(first, hidden, custom.outwardKey);
  const retire = (entry: LinkType, params?: Record<string, string>) =>
    f.request(f.admin, adminPath + '/' + entry.id + (params ? '?' + new URLSearchParams(params) : ''), 'DELETE');
  await rejected(await retire(custom), 409, 'ISSUE_CONFIG_IN_USE');
  await rejected(await retire(custom, {replacementId: randomUUID()}), 404, 'NOT_FOUND');
  await rejected(await retire(custom, {replacementId: related.id, removeLinks: 'true'}), 400, 'INVALID_INPUT');
  const current = async (actor: typeof f.admin, issue: Issue) =>
    (await response<Page<Link>>(await f.request(actor, path(issue.key)), 200)).items;
  assert.equal((await current(f.admin, first)).length, 4);
  const remap = await response<{migrationId: string}>(await retire(custom, {replacementId: related.id}), 202);
  await waitForIssueConfigMigration(f, remap.migrationId, f.admin);
  assert.deepEqual((await current(f.admin, first)).map(edge => edge.issue.id).sort(), [second.id, hidden.id].sort());
  assert.deepEqual((await current(f.viewer, first)).map(edge => edge.id), [existing.id]);
  const visibleHistory = await response<Page<IssueHistory>>(await f.request(f.viewer, '/issues/' + first.key + '/history'), 200);
  assert.ok(visibleHistory.items.some(({before}) =>
    typeof before === 'object' && before !== null && 'label' in before && before.label === 'Сверяется с'));
  assert.ok(!JSON.stringify(visibleHistory).includes(hidden.key));
  const removal = await response<{migrationId: string}>(await retire(related, {removeLinks: 'true'}), 202);
  await waitForIssueConfigMigration(f, removal.migrationId, f.admin);
  assert.deepEqual(await current(f.admin, first), []);
  assert.deepEqual(await current(f.admin, hidden), []);
  const changes = await f.db.pool.query(
    `SELECT payload FROM outbox_events WHERE type='issue-config.catalogue.changed'
     AND payload->>'configurationId'=ANY($1::text[]) AND payload->>'operation'='deleted'`,
    [[custom.id, related.id]],
  );
  assert.equal(changes.rowCount, 2, 'one bulk event for each retirement');
});
