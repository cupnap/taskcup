import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {Issue, IssueHistory, IssueOptions, Page, WorkflowEdge, WorkflowState} from '@taskcup/shared';
import {waitForIssueConfigMigration} from './fixtures/issue-config-migration';
import {issueFixture, rejected, response} from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
const workflowPath = (f: Fixture) => '/projects/' + f.main.id + '/workflow';

async function configure(f: Fixture, resolution: NonNullable<WorkflowEdge['resolution']>) {
  const base = workflowPath(f);
  const state = await response<WorkflowState>(await f.request(f.admin, base), 200);
  const scheme = state.draft ?? state.live;
  const done = scheme.statuses.find(status => status.category === 'done')!;
  scheme.workflows[0]!.transitions.find(edge => edge.to === done.id)!.resolution = resolution;
  return {
    done,
    working: scheme.statuses.find(status => status.category === 'in_progress')!,
    draft: {version: state.version, scheme},
  };
}

async function search(f: Fixture, q: string) {
  const path = '/query/search?' + new URLSearchParams({q});
  const result = await response<Page<Issue>>(await f.request(f.viewer, path), 200);
  return result.items.map(issue => issue.key);
}

test('built-in resolution keys remain accepted and are exposed on the issue and in TQL', async (t) => {
  const f = await issueFixture(t);
  const base = workflowPath(f);
  const {draft, done} = await configure(f, 'duplicate');
  const saved = await response<WorkflowState>(await f.request(f.admin, base + '/draft', 'PUT', draft), 200);
  await response(await f.request(f.admin, base + '/publish', 'POST', {version: saved.version}), 200);
  const closed = await response<Issue>(
    await f.request(f.member, f.list, 'POST', {title: 'Дубликат акта приёмки', statusId: done.id}), 201);
  assert.equal(closed.extensions?.resolution, 'duplicate');
  assert.equal(closed.resolution?.name, 'Дубликат');
  assert.deepEqual(await search(f, 'resolution = "дубликат"'), [closed.key]);
  assert.deepEqual(await search(f, 'resolution = duplicate'), [closed.key]);
  assert.deepEqual(await search(f, 'resolution IS NOT EMPTY ORDER BY resolution'), [closed.key]);
});

test('custom resolution UUIDs survive workflow publication, have display history and clear on reopening', async (t) => {
  const f = await issueFixture(t);
  const base = workflowPath(f);
  const {rows: [resolution]} = await f.db.pool.query<{id: string}>(
    "INSERT INTO issue_resolutions(name,description,position) VALUES('Склад подтвердил','Акт приёмки есть в архиве',5) RETURNING id");
  const bad = await configure(f, randomUUID());
  await rejected(await f.request(f.admin, base + '/draft', 'PUT', bad.draft), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, base + '/draft', 'PUT', bad.draft), 403, 'FORBIDDEN');
  const {done, working, draft} = await configure(f, resolution!.id);
  const saved = await response<WorkflowState>(await f.request(f.admin, base + '/draft', 'PUT', draft), 200);
  await response(await f.request(f.admin, base + '/publish', 'POST', {version: saved.version}), 200);
  const options = await response<IssueOptions>(
    await f.request(f.admin, base + '/issue-options'), 200);
  assert.ok(options.resolutions?.some(choice => choice.id === resolution!.id));
  const closed = await response<Issue>(
    await f.request(f.member, f.list, 'POST', {title: 'Закрыть сверку с архивом', statusId: done.id}), 201);
  const open = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Проверить расхождения'}), 201);
  assert.equal(closed.resolution?.name, 'Склад подтвердил');
  assert.equal(closed.resolution?.id, resolution!.id);
  assert.deepEqual(await search(f, 'resolution = ' + resolution!.id), [closed.key]);
  assert.deepEqual(await search(f, 'resolution IS EMPTY'), [open.key]);
  assert.deepEqual(await search(f, 'ORDER BY resolution ASC NULLS LAST'), [closed.key, open.key]);

  const issue = '/issues/' + closed.key;
  await rejected(await f.request(f.viewer, issue, 'PATCH', {statusId: working.id}), 403, 'FORBIDDEN');
  const reopened = await response<Issue>(
    await f.request(f.member, issue, 'PATCH', {statusId: working.id}), 200);
  assert.equal(reopened.resolution, null);
  assert.deepEqual(await search(f, 'resolution IN ("Склад подтвердил")'), []);
  assert.deepEqual(await search(f, 'resolution WAS "Склад подтвердил"'), [closed.key]);
  assert.deepEqual(await search(f, 'resolution CHANGED FROM "Склад подтвердил" TO EMPTY'), [closed.key]);
  const history = await response<Page<IssueHistory>>(await f.request(f.viewer, issue + '/history'), 200);
  assert.deepEqual(history.items.filter(item => item.field === 'resolution').map(item => item.display?.beforeText),
    ['Склад подтвердил', null]);
  const unknown = await f.request(f.viewer, '/query/search?' + new URLSearchParams({q: 'resolution = "Не существует"'}));
  assert.equal(unknown.status, 400);
});

test('workflow default-resolution action follows the active default without changing published workflow', async (t) => {
  const f = await issueFixture(t);
  const base = workflowPath(f);
  const {done, draft} = await configure(f, 'default');
  const saved = await response<WorkflowState>(await f.request(f.admin, base + '/draft', 'PUT', draft), 200);
  await response(await f.request(f.admin, base + '/publish', 'POST', {version: saved.version}), 200);
  const finish = async (title: string) => response<Issue>(
    await f.request(f.member, f.list, 'POST', {title, statusId: done.id}), 201);
  const before = await finish('Закрыть заявку на выдачу');
  assert.equal(before.resolution?.name, 'Готово');
  await f.db.transaction(async ({client}) => {
    await client.query('UPDATE issue_resolutions SET is_default=false WHERE is_default');
    await client.query("UPDATE issue_resolutions SET is_default=true WHERE legacy_key='wont_do'");
  });
  const after = await finish('Закрыть заявку на возврат');
  assert.equal(after.resolution?.name, 'Не будет сделано');
  assert.deepEqual(await search(f, 'ORDER BY resolution'), [before.key, after.key]);
});

test('resolution can be required and selected on a workflow screen with transition permission only', async (t) => {
  const f = await issueFixture(t);
  const base = workflowPath(f);
  const {rows: [resolution]} = await f.db.pool.query<{id: string}>(
    "INSERT INTO issue_resolutions(name,position) VALUES('Решение оформлено актом',5) RETURNING id");
  const {done, draft} = await configure(f, 'default');
  const edge = draft.scheme.workflows[0]!.transitions.find(candidate => candidate.to === done.id)!;
  delete edge.resolution;
  edge.screenFields = ['resolutionId'];
  edge.requiredFields = ['resolutionId'];
  const saved = await response<WorkflowState>(await f.request(f.admin, base + '/draft', 'PUT', draft), 200);
  await response(await f.request(f.admin, base + '/publish', 'POST', {version: saved.version}), 200);
  const created = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Утвердить акт склада'}), 201);
  const path = '/issues/' + created.key;
  const body = {statusId: done.id, resolutionId: resolution!.id};
  await rejected(await f.request(f.member, path, 'PATCH', {resolutionId: resolution!.id}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, path, 'PATCH', body), 403, 'FORBIDDEN');
  await f.db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'role:viewer') WHERE action='issue.transition'");
  await rejected(await f.request(f.viewer, path, 'PATCH', {statusId: done.id}), 422, 'WORKFLOW_REQUIRED_FIELD');
  await rejected(await f.request(f.viewer, path, 'PATCH', {...body, resolutionId: randomUUID()}), 400, 'INVALID_INPUT');
  const closed = await response<Issue>(await f.request(f.viewer, path, 'PATCH', body), 200);
  assert.equal(closed.statusId, done.id);
  assert.equal(closed.resolution?.id, resolution!.id);
});

test('draft save and resolution retirement cannot leave a dangling workflow reference', async (t) => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.outsider.id]);
  const catalogue = '/admin/issue-config/resolutions';
  const created = await response<{id: string; version: number}>(await f.request(f.outsider, catalogue, 'POST',
    {name: 'Акт подтверждён диспетчером'}), 201);
  const {draft, done} = await configure(f, created.id);
  const pathname = catalogue + '/' + created.id + '?version=' + created.version;
  const [saved, retired] = await Promise.all([
    f.request(f.admin, workflowPath(f) + '/draft', 'PUT', draft),
    f.request(f.outsider, pathname, 'DELETE'),
  ]);
  if (saved.status === 200) {
    await response<WorkflowState>(saved, 200);
    await rejected(retired, 409, 'ISSUE_CONFIG_IN_USE');
  } else {
    await rejected(saved, 400, 'INVALID_INPUT');
    await response(retired, 204);
  }
  const read = await response<WorkflowState>(await f.request(f.admin, workflowPath(f)), 200);
  const resolution = read.draft?.workflows[0]?.transitions.find(edge => edge.to === done.id)?.resolution;
  assert.equal(resolution, saved.status === 200 ? created.id : undefined);
});

test('a transition waiting on a concurrent default change uses the newly committed resolution', async (t) => {
  const f = await issueFixture(t);
  const {done, draft} = await configure(f, 'default');
  const base = workflowPath(f);
  const {version} = await response<WorkflowState>(await f.request(f.admin, base + '/draft', 'PUT', draft), 200);
  await response(await f.request(f.admin, base + '/publish', 'POST', {version}), 200);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Проверить решение диспетчера'}), 201);
  let closing: Promise<Response> | undefined;
  try {
    await f.db.transaction(async ({client}) => {
      await client.query('UPDATE issue_resolutions SET is_default=false WHERE is_default');
      await client.query("UPDATE issue_resolutions SET is_default=true WHERE legacy_key='wont_do'");
      closing = f.request(f.member, '/issues/' + issue.key, 'PATCH', {statusId: done.id});
      for (let attempt = 0; attempt < 100; attempt++) {
        const {rows: [row]} = await f.db.pool.query<{waiting: boolean}>(
          `SELECT EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'
             AND query LIKE 'SELECT id FROM issue_resolutions WHERE retired_at IS NULL%') AS waiting`,
        );
        if (row!.waiting) return;
        await delay(10);
      }
      assert.fail('Transition did not wait on the default resolution lock');
    });
    assert.equal((await response<Issue>(await closing!, 200)).resolution?.name, 'Не будет сделано');
  } finally {
    await closing;
  }
});

test('retiring an occupied default resolution migrates issues, draft and live workflows durably', async (t) => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.outsider.id]);
  const catalogue = '/admin/issue-config/resolutions';
  const add = async (name: string, isDefault = false) => response<{id: string; version: number}>(
    await f.request(f.outsider, catalogue, 'POST', {name, isDefault}), 201);
  const source = await add('Проверено руководителем', true);
  const replacement = await add('Согласовано комиссией');
  const base = workflowPath(f);
  const {done, draft} = await configure(f, source.id);
  const saved = await response<WorkflowState>(await f.request(f.admin, base + '/draft', 'PUT', draft), 200);
  const live = await response<WorkflowState>(await f.request(f.admin, base + '/publish', 'POST',
    {version: saved.version}), 200);
  const secondDraft = await response<WorkflowState>(await f.request(f.admin, base + '/draft', 'PUT',
    {version: live.version, scheme: live.live}), 200);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST',
    {title: 'Подписать акт комиссии', statusId: done.id}), 201);
  assert.equal(issue.resolution?.id, source.id);

  const deletion = (id: string, version = source.version) => catalogue + '/' + source.id +
    '?' + new URLSearchParams({version: String(version), replacementId: id});
  await rejected(await f.request(f.admin, deletion(replacement.id), 'DELETE'), 403, 'FORBIDDEN');
  await rejected(await f.request(f.outsider, deletion(source.id), 'DELETE'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.outsider, deletion(randomUUID()), 'DELETE'), 404, 'NOT_FOUND');
  await rejected(await f.request(f.outsider, deletion(replacement.id, source.version + 1), 'DELETE'), 409, 'ISSUE_CONFIG_STALE');
  await rejected(await f.request(f.outsider, catalogue + '/' + source.id, 'DELETE'), 409, 'ISSUE_CONFIG_IN_USE');
  const {migrationId} = await response<{migrationId: string}>(await f.request(f.outsider, deletion(replacement.id), 'DELETE'), 202);
  await waitForIssueConfigMigration(f, migrationId);
  await rejected(await f.request(f.outsider, deletion(replacement.id), 'DELETE'), 404, 'NOT_FOUND');

  const path = '/issues/' + issue.key;
  const moved = await response<Issue>(await f.request(f.viewer, path), 200);
  assert.equal(moved.resolution?.id, replacement.id);
  assert.equal(moved.resolution?.isDefault, true);
  assert.equal(moved.resolvedAt, issue.resolvedAt);
  assert.equal(moved.statusId, done.id);
  const state = await response<WorkflowState>(await f.request(f.admin, base), 200);
  for (const scheme of [state.live, state.draft])
    assert.equal(scheme?.workflows[0]?.transitions.find(edge => edge.to === done.id)?.resolution, replacement.id);
  await rejected(await f.request(f.admin, base + '/publish', 'POST',
    {version: secondDraft.version}), 409, 'WORKFLOW_STALE');
  const history = await response<Page<IssueHistory>>(await f.request(f.viewer, path + '/history'), 200);
  assert.deepEqual(history.items.filter(item => item.field === 'resolution')
    .map(item => [item.display?.beforeText, item.display?.afterText]),
  [['Проверено руководителем', 'Согласовано комиссией'], [null, 'Проверено руководителем']]);
  assert.deepEqual(await search(f, 'resolution WAS ' + source.id), [issue.key]);
  assert.deepEqual(await search(f, 'resolution = ' + replacement.id), [issue.key]);
  const audit = await f.db.pool.query(
    "SELECT count(*)::int AS count FROM audit_entries WHERE action='issue-config.manage' AND method='DELETE' AND object_id=$1",
    [source.id]);
  assert.equal(audit.rows[0]!.count, 1);
  const event = await f.db.pool.query(
    "SELECT count(*)::int AS count FROM outbox_events WHERE type='issue-config.catalogue.changed' AND payload->>'operation'='deleted' AND payload->>'configurationId'=$1",
    [source.id]);
  assert.equal(event.rows[0]!.count, 1);
});

test('a built-in resolution replacement rewrites pre-upgrade workflow aliases and keeps history searchable', async (t) => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.outsider.id]);
  const base = workflowPath(f);
  const {draft, done} = await configure(f, 'duplicate');
  await f.db.pool.query('UPDATE workflow_schemes SET live=$2,draft=$2 WHERE project_id=$1', [f.main.id, draft.scheme]);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST',
    {title: 'Объединить две накладные на выдачу', statusId: done.id}), 201);
  assert.equal(issue.extensions?.resolution, 'duplicate');
  const options = await response<IssueOptions>(await f.request(f.admin, base + '/issue-options'), 200);
  const replacement = options.resolutions!.find(entry => entry.legacyKey === 'done')!;
  const path = '/admin/issue-config/resolutions/' + issue.resolution!.id +
    '?' + new URLSearchParams({replacementId: replacement.id});
  const {migrationId} = await response<{migrationId: string}>(await f.request(f.outsider, path, 'DELETE'), 202);
  await waitForIssueConfigMigration(f, migrationId);
  const state = await response<WorkflowState>(await f.request(f.admin, base), 200);
  for (const scheme of [state.live, state.draft])
    assert.equal(scheme?.workflows[0]?.transitions.find(edge => edge.to === done.id)?.resolution, replacement.id);
  const moved = await response<Issue>(await f.request(f.viewer, '/issues/' + issue.key), 200);
  assert.equal(moved.extensions?.resolution, 'done');
  assert.deepEqual(await search(f, 'resolution WAS duplicate'), [issue.key]);
  assert.deepEqual(await search(f, 'resolution CHANGED FROM duplicate TO done'), [issue.key]);
});
