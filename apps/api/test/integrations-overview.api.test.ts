import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {IntegrationsOverview, ProjectPlugin, ProjectRepository} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
const overview = '/admin/integrations/overview';

async function sysadmin(f: Fixture, name = 'Инспектор Отправки') {
  const person = await f.user(name);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [person.id]);
  return person;
}
async function plugin(f: Fixture, key: string, projectIds: string[] | null, enabled = true) {
  const {rows: [account]} = await f.db.pool.query<{id: string}>(
    "INSERT INTO users(name,email,service_account) VALUES($1,$2,true) RETURNING id", ['Плагин ' + key, randomUUID() + '@plugins.test']);
  const id = randomUUID();
  const manifest = {
    schemaVersion: 1, key, name: 'Учёт времени «' + key + '»', author: 'ООО «Северный ветер»', version: '1.4.0', kind: 'static',
    description: '', scopes: [], events: [], modules: [{key: 'panel', slot: 'issue.panel', title: {ru: 'Время', en: 'Time'}, url: '/panel.html'}],
  };
  await f.db.pool.query(
    'INSERT INTO plugin_installations(id,key,manifest,enabled,account_id,project_ids) VALUES($1,$2,$3,$4,$5,$6)',
    [id, key, manifest, enabled, account!.id, projectIds]);
  return id;
}
async function failedOperation(f: Fixture, installation: string, key: string, age: string) {
  const {rows: [actor]} = await f.db.pool.query<{id: string}>('SELECT account_id AS id FROM plugin_installations WHERE id=$1', [installation]);
  await f.db.pool.query(
    `INSERT INTO plugin_operations(id,key,event,status,actor_id,installation_id,manifest,created_at)
     SELECT $1,$2,'updated','failed',$3,$4,manifest,statement_timestamp()-$5::interval FROM plugin_installations WHERE id=$4`,
    [randomUUID(), key, actor!.id, installation, age]);
}
async function seedJournals(f: Fixture) {
  const db = f.db.pool;
  const {rows: [owner]} = await db.query<{id: string}>('SELECT id FROM users LIMIT 1');
  const hook = async (projectId: string | null, name: string) => (await db.query<{id: string}>(
    `INSERT INTO webhook_subscriptions(project_id,owner_id,actor_id,name,url,events) VALUES($1,$2,$2,$3,'https://hooks.example.test/in',$4)
     RETURNING id`, [projectId, owner!.id, name, ['issue.created']])).rows[0]!.id;
  const global = await hook(null, 'Склад — синхронизация остатков');
  const local = await hook(f.main.id, 'Проектный приёмник');
  const delivery = (subscription: string, status: string, age: string) => db.query(
    `INSERT INTO webhook_deliveries(subscription_id,event_id,event_type,event_at,targets,status,finished_at)
     VALUES($1,$2,'issue.created',now(),'[]',$3,statement_timestamp()-$4::interval)`, [subscription, randomUUID(), status, age]);
  await delivery(global, 'failed', '2 hours');
  await delivery(global, 'failed', '23 hours 50 minutes');
  await delivery(global, 'failed', '25 hours');
  await delivery(global, 'delivered', '1 hour');
  await delivery(local, 'failed', '1 hour');

  await db.query("INSERT INTO mail_smtp(host,port,security,username,sender) VALUES('smtp.example.test',587,'starttls','taskcup','taskcup@example.test')");
  const mail = (state: string, age: string) => db.query(
    "INSERT INTO mail_delivery(user_id,state,completed_at) VALUES($1,$2,statement_timestamp()-$3::interval)", [owner!.id, state, age]);
  await mail('failed', '30 minutes');
  await mail('uncertain', '3 hours');
  await mail('failed', '2 days');
  await mail('sent', '10 minutes');
  const {rows: [handler]} = await db.query<{id: string}>(
    `INSERT INTO mail_inbox_handlers(project_id,host,port,username,address,folder,error_folder,interval_seconds,enabled,create_issue,
       comment_on_reply,unknown_sender,require_authentication,sender_limit_per_hour)
     VALUES($1,'imap.example.test',993,'support','support@example.test','INBOX','Ошибки',60,true,true,true,'reject',false,30) RETURNING id`,
    [f.main.id]);
  const inbox = (status: string, age: string) => db.query(
    "INSERT INTO mail_inbox_logs(handler_id,at,kind,status,code) VALUES($1,statement_timestamp()-$2::interval,'message',$3,'MAIL_TEST')",
    [handler!.id, age, status]);
  await inbox('error', '4 hours');
  await inbox('error', '26 hours');
  await inbox('success', '1 hour');

  const {rows: [connection]} = await db.query<{id: string}>(
    "INSERT INTO vcs_connections(name,provider,base_url) VALUES('GitLab склада','gitlab','https://gitlab.example.test') RETURNING id");
  const repository = async (path: string) => (await db.query<{id: string}>(
    "INSERT INTO vcs_repositories(connection_id,external_id,name,path,url) VALUES($1,$2,$3,$4,$5) RETURNING id",
    [connection!.id, randomUUID(), path.split('/').at(-1), path, 'https://gitlab.example.test/' + path])).rows[0]!.id;
  const linked = await repository('warehouse/остатки-api');
  await repository('warehouse/unlinked');
  await db.query('INSERT INTO vcs_repository_projects(repository_id,project_id) VALUES($1,$2)', [linked, f.main.id]);
  const vcs = (status: string, age: string) => db.query(
    "INSERT INTO vcs_deliveries(connection_id,delivery_key,status,processed_at) VALUES($1,$2,$3,statement_timestamp()-$4::interval)",
    [connection!.id, randomUUID(), status, age]);
  await vcs('failed', '5 hours');
  await vcs('failed', '3 days');
  await vcs('processed', '1 hour');
  await db.query("INSERT INTO vcs_jobs(connection_id,kind,status,updated_at) VALUES($1,'sync','failed',statement_timestamp()-interval '1 hour')",
    [connection!.id]);

  await db.query(
    "INSERT INTO api_tokens(owner_id,token_hash,name,scopes,expires_at) VALUES($1,$2,'Интеграция 1С',ARRAY['read'],now()+interval '30 days')",
    [owner!.id, randomUUID()]);
  await db.query(
    "INSERT INTO api_tokens(owner_id,token_hash,name,scopes,expires_at,revoked_at) VALUES($1,$2,'Отозванный',ARRAY['read'],now()+interval '30 days',now())",
    [owner!.id, randomUUID()]);
  const site = await plugin(f, 'time-tracking', null);
  await failedOperation(f, site, 'time-tracking', '1 hour');
  await failedOperation(f, site, 'time-tracking', '2 days');
  const other = await f.project('QA', f.outsider);
  const foreign = await plugin(f, 'qa-checklists', [other.id]);
  await failedOperation(f, foreign, 'qa-checklists', '1 hour');
  const local2 = await plugin(f, 'ship-labels', [f.main.id], false);
  await failedOperation(f, local2, 'ship-labels', '2 hours');
  const {rows: [app]} = await f.db.pool.query<{id: string}>(`INSERT INTO chat_installations(provider,name,app_id,tenant_id)
    VALUES('teams','Склад в Teams','teams-app-'||gen_random_uuid(),'tenant-'||gen_random_uuid()) RETURNING id`);
  const {rows: [channel]} = await f.db.pool.query<{id: string}>(
    "INSERT INTO chat_conversations(installation_id,external_id,name) VALUES($1,'19:sklad','Склад · смена') RETURNING id", [app!.id]);
  await f.db.pool.query('INSERT INTO chat_project_channels(project_id,conversation_id) VALUES($1,$2)', [f.main.id, channel!.id]);
  for (const [age, key] of [['1 hour', 'fresh'], ['2 days', 'old']])
    await f.db.pool.query(`INSERT INTO chat_deliveries(source_key,kind,conversation_id,project_id,state,created_at)
      VALUES($1,'channel',$2,$3,'failed',statement_timestamp()-$4::interval)`, ['overview-' + key + '-' + channel!.id, channel!.id, f.main.id, age]);
}

test('integration overview counts only failures from the last 24 hours for a system administrator', async t => {
  const f = await issueFixture(t);
  await seedJournals(f);
  const admin = await sysadmin(f);
  const body = await response<IntegrationsOverview>(await f.request(admin, overview), 200);
  assert.ok(Date.now() - Date.parse(body.since) > 23.9 * 3600_000 && Date.now() - Date.parse(body.since) < 24.1 * 3600_000);
  const accounts = (await f.db.pool.query<{n: number}>('SELECT count(*)::int AS n FROM users WHERE service_account AND active')).rows[0]!.n;
  assert.deepEqual(body.cards, [
    {kind: 'tokens', state: 'configured', tokens: 1, accounts},
    {kind: 'webhooks', state: 'failing', webhooks: 1, errors: 2},
    {kind: 'mail', state: 'failing', outgoing: true, handlers: 1, errors: 3},
    {kind: 'git', state: 'failing', connections: 1, repositories: 1, errors: 2},
    {kind: 'plugins', state: 'failing', installed: 3, enabled: 2, errors: 3},
    {kind: 'chat', state: 'failing', apps: 1, channels: 1, errors: 1},
    {kind: 'mcp', state: 'configured', groups: 3, sessions: 0},
  ]);
});

test('integration overview reports unconfigured integrations without failures on an empty system', async t => {
  const f = await issueFixture(t);
  const admin = await sysadmin(f);
  const body = await response<IntegrationsOverview>(await f.request(admin, overview), 200);
  assert.deepEqual(body.cards, [
    {kind: 'tokens', state: 'unconfigured', tokens: 0, accounts: 0},
    {kind: 'webhooks', state: 'unconfigured', webhooks: 0, errors: 0},
    {kind: 'mail', state: 'unconfigured', outgoing: false, handlers: 0, errors: 0},
    {kind: 'git', state: 'unconfigured', connections: 0, repositories: 0, errors: 0},
    {kind: 'plugins', state: 'unconfigured', installed: 0, enabled: 0, errors: 0},
    {kind: 'chat', state: 'unconfigured', apps: 0, channels: 0, errors: 0},
    {kind: 'mcp', state: 'configured', groups: 3, sessions: 0},
  ]);
});

test('integration overview shows each card only to holders of its grant', async t => {
  const f = await issueFixture(t);
  await seedJournals(f);
  await rejected(await f.request(f.member, overview), 404, 'NOT_FOUND');
  await rejected(await f.request(f.viewer, overview), 404, 'NOT_FOUND');
  const delegated = await response<IntegrationsOverview>(await f.request(f.admin, overview), 200);
  assert.deepEqual(delegated.cards, [{kind: 'plugins', state: 'failing', installed: 1, enabled: 0, errors: 1}]);
  const foreign = await response<IntegrationsOverview>(await f.request(f.outsider, overview), 200);
  assert.deepEqual(foreign.cards, [{kind: 'plugins', state: 'failing', installed: 1, enabled: 1, errors: 1}]);
  const admin = await sysadmin(f);
  await rejected(await f.request(admin, overview + '?days=7'), 400, 'INVALID_INPUT');
  await rejected(await f.request(admin, overview + '?cursor=мусор'), 400, 'INVALID_INPUT');
  const anonymous = await fetch(f.base + overview);
  assert.equal(anonymous.status, 401);
});

test('project development lists linked repositories to project readers only', async t => {
  const f = await issueFixture(t);
  await seedJournals(f);
  const path = '/projects/' + f.main.id + '/repositories';
  const page = await response<{items: ProjectRepository[]; nextCursor: string | null}>(await f.request(f.viewer, path), 200);
  assert.deepEqual(page.items.map(({name, path: repo, provider, connection, url}) => ({name, repo, provider, connection, url})), [{
    name: 'остатки-api', repo: 'warehouse/остатки-api', provider: 'gitlab', connection: 'GitLab склада',
    url: 'https://gitlab.example.test/warehouse/остатки-api',
  }]);
  assert.equal(page.nextCursor, null);
  await rejected(await f.request(f.outsider, path), 404, 'NOT_FOUND');
  await rejected(await f.request(f.viewer, '/projects/' + randomUUID() + '/repositories'), 404, 'NOT_FOUND');
  await rejected(await f.request(f.viewer, '/projects/мусор/repositories'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, path + '?limit=0'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, path + '?cursor=мусор'), 400, 'INVALID_INPUT');
});

test('project plugins list the enabled site-wide and project installations', async t => {
  const f = await issueFixture(t);
  await seedJournals(f);
  await f.db.pool.query("UPDATE plugin_installations SET enabled=true WHERE key='ship-labels'");
  const path = '/projects/' + f.main.id + '/plugins';
  const page = await response<{items: ProjectPlugin[]; nextCursor: string | null}>(await f.request(f.viewer, path + '?limit=1'), 200);
  assert.equal(page.items.length, 1);
  const rest = await response<{items: ProjectPlugin[]}>(await f.request(f.viewer, path + '?limit=1&cursor=' + page.nextCursor), 200);
  assert.deepEqual([...page.items, ...rest.items].map(({key, scope, modules, name, version}) => ({key, scope, modules, name, version})), [
    {key: 'ship-labels', scope: 'project', modules: 1, name: 'Учёт времени «ship-labels»', version: '1.4.0'},
    {key: 'time-tracking', scope: 'site', modules: 1, name: 'Учёт времени «time-tracking»', version: '1.4.0'},
  ]);
  await f.db.pool.query("UPDATE plugin_installations SET enabled=false WHERE key='time-tracking'");
  const enabled = await response<{items: ProjectPlugin[]}>(await f.request(f.member, path), 200);
  assert.deepEqual(enabled.items.map(({key}) => key), ['ship-labels']);
  await rejected(await f.request(f.outsider, path), 404, 'NOT_FOUND');
  await rejected(await f.request(f.member, '/projects/мусор/plugins'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.member, path + '?limit=500'), 400, 'INVALID_INPUT');
});
