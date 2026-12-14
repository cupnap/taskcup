import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {Board, Page, ReleaseVersion, VersionTransfer} from '@taskcup/shared';
import {seedPerfIssues} from '../src/seed-perf';
import {waitForVersionTransfer} from './fixtures/version-transfer';
import type {TestDataset} from './harness';
import {issueFixture, response} from './issues-fixture';
import {perfProject, perfSources} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const volume = 200_000;
const key = 'BULKV';
const tables = ['issues', 'issue_statuses', 'release_versions', 'release_issue_versions', 'release_version_progress', 'issue_history'];
const dataset: TestDataset = {
  name: 'releasebulk',
  sources: [__filename, ...perfSources],
  async build(pool) {
    await disablePerfAutoAnalyze(pool, tables);
    const project = await seedPerfIssues(pool, key, 0, {analyze: false});
    const {rows: [ready]} = await pool.query<{id: string}>(
      "SELECT id FROM issue_statuses WHERE project_id=$1 AND category='done' ORDER BY position LIMIT 1", [project.id],
    );
    await seedPerfIssues(pool, key, volume, {analyze: false, issueValues: {statusId: ready!.id}});
    await pool.query("INSERT INTO release_versions(project_id,name,position) VALUES ($1,'План выпуска 1.0',1)", [project.id]);
    await pool.query(`INSERT INTO release_issue_versions(project_id,issue_id,field,version_id)
      SELECT i.project_id,i.id,'fixVersions',v.id FROM issues i JOIN release_versions v ON v.project_id=i.project_id
      WHERE i.project_id=$1`, [project.id]);
  },
};

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
const p95 = (samples: number[]) => [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1]!;

async function writers(
  t: TestContext, f: Fixture, label: string, projectId: string, inVersionKey: string, otherKey: string,
  otherVersion: string, op: () => Promise<Response>, versions: string,
) {
  let completed = false;
  const stats = {create: [] as number[], patchMember: [] as number[], patchVersionOther: [] as number[]};
  const codes: Record<keyof typeof stats, Record<number, number>> = {create: {}, patchMember: {}, patchVersionOther: {}};
  const run = async (name: keyof typeof stats, call: (n: number) => Promise<Response>) => {
    for (let n = 1; !completed; n++) {
      const start = performance.now();
      const res = await call(n);
      await res.text();
      stats[name].push(performance.now() - start);
      codes[name][res.status] = (codes[name][res.status] ?? 0) + 1;
      await delay(20);
    }
  };
  const activeWriters = Promise.allSettled([
    run('create', n => f.request(f.admin, '/projects/' + projectId + '/issues', 'POST', {title: 'Сверка нового накладного листа ' + n})),
    run('patchMember', n => f.request(f.admin, '/issues/' + inVersionKey, 'PATCH', {title: 'Правка карточки версии ' + n})),
    run('patchVersionOther', n => f.request(f.admin, '/issues/' + otherKey, 'PATCH', {
      extensions: {fixVersions: n % 2 ? [otherVersion] : []},
    })),
  ]);
  const start = performance.now();
  let result: VersionTransfer;
  try {
    const job = await response<VersionTransfer>(await op(), 202);
    const acceptedMs = performance.now() - start;
    result = await waitForVersionTransfer(f, versions, job.transferId, 300_000);
    t.diagnostic(label + ' | accepted ' + acceptedMs.toFixed(0) + ' ms | completed ' + (performance.now() - start).toFixed(0) + ' ms');
  } finally {
    completed = true;
    const settled = await activeWriters;
    for (const writer of settled) if (writer.status === 'rejected') throw writer.reason;
  }
  for (const name of Object.keys(stats) as (keyof typeof stats)[]) {
    const samples = stats[name];
    const latency = p95(samples);
    t.diagnostic(`${label} | ${name} p95 ${latency.toFixed(0)} ms, n=${samples.length}, HTTP ${JSON.stringify(codes[name])}`);
    assert.ok(samples.length >= 25, label + ' had fewer than 25 concurrent samples for ' + name);
    assert.deepEqual(codes[name], {[name === 'create' ? 201 : 200]: samples.length}, label + ' returned a write error');
    assert.ok(latency < 300, label + ' p95 must stay below 300 ms for ' + name);
  }
  return result;
}

for (const stats of perfStatsModes()) test('200k: release, merge, delete and Kanban release with concurrent writes (' + stats + ')', {
  timeout: 1_800_000,
}, async t => {
  const f = await issueFixture(t, undefined, dataset);
  const project = await perfProject(f.db.pool, key);
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'admin'),($1,$3,'viewer')", [project.id, f.admin.id, f.viewer.id]);
  const projectPath = '/projects/' + project.id;
  const versions = projectPath + '/versions';
  const addVersion = async (name: string) => response<ReleaseVersion>(await f.request(f.admin, versions, 'POST', {name}), 201);
  const {rows: [seedStatus]} = await f.db.pool.query<{id: string}>(
    'SELECT status_id AS id FROM issues WHERE project_id=$1 AND number=1', [project.id],
  );
  const phase = async (category: 'todo' | 'done') => {
    // Reclassify the seeded workflow status in place. Rewriting all issues
    // here would benchmark fixture preparation and bloat the same table before
    // every run. Only the real operations below write all 200k memberships.
    await f.db.pool.query('UPDATE issue_statuses SET category=$2 WHERE id=$1', [seedStatus!.id, category]);
    await analyzePerfTables(f.db.pool, stats, tables);
  };
  const members = async (id: string) => (await f.db.pool.query<{n: number}>(
    "SELECT count(*)::int AS n FROM release_issue_versions WHERE version_id=$1 AND field='fixVersions'", [id],
  )).rows[0]!.n;
  const event = async (id: string, operation: string) => assert.equal((await f.db.pool.query(
    `SELECT 1 FROM outbox_events WHERE type='releases.changed'
       AND payload->>'versionId'=$1 AND payload->>'operation'=$2`, [id, operation],
  )).rowCount, 1, 'Expected precisely one ' + operation + ' event');

  await analyzePerfTables(f.db.pool, stats, tables);
  const first = await response<Page<ReleaseVersion>>(await f.request(f.viewer, versions), 200);
  let source = first.items[0]!.id;
  assert.equal(await members(source), volume);
  for (let run = 1; run <= 3; run++) {
    const samples: number[] = [];
    for (let i = 0; i < 25; i++) {
      const start = performance.now();
      const page = await response<Page<ReleaseVersion>>(await f.request(f.viewer, versions + '?limit=50'), 200);
      const progress = page.items.find(({id}) => id === source)?.progress;
      assert.ok(progress);
      assert.equal(progress.todo + progress.inProgress + progress.done, volume);
      if (i >= 5) samples.push(performance.now() - start);
    }
    const latency = p95(samples);
    t.diagnostic(`${stats} run ${run} versions list (one version holds 200k) p95 ${latency.toFixed(0)} ms`);
    assert.ok(latency < 300, 'Versions list p95 must stay below 300 ms');
  }

  const otherVersion = await addVersion('Независимый план возвратов');
  const otherIssue = await response<{key: string}>(await f.request(f.admin, projectPath + '/issues', 'POST', {
    title: 'Задача независимой версии',
  }), 201);
  const board = await response<Board>(await f.request(f.admin, projectPath + '/boards', 'POST', {
    name: 'Приёмка и отгрузка', kind: 'kanban',
  }), 201);
  assert.ok(board.columns.at(-1)?.statusIds.includes(seedStatus!.id));
  for (let run = 1; run <= 3; run++) {
    const {id: releaseTarget} = await addVersion('Перенос незавершённых ' + run);
    const {id: mergeTarget} = await addVersion('Сводный план ' + run);
    const {id: deleteTarget} = await addVersion('План на доске ' + run);
    const write = (label: string, op: () => Promise<Response>) => writers(
      t, f, stats + ' run ' + run + ' ' + label, project.id, key + '-1', otherIssue.key, otherVersion.id, op, versions,
    );
    await phase('todo');
    await write('release', () => f.request(f.admin, versions + '/' + source + '/release', 'POST', {moveToId: releaseTarget}));
    assert.equal(await members(source), 0);
    assert.equal(await members(releaseTarget), volume);
    await event(source, 'release');
    await analyzePerfTables(f.db.pool, stats, tables);

    await write('merge', () => f.request(f.admin, versions + '/' + releaseTarget + '/merge', 'POST', {targetId: mergeTarget}));
    assert.equal(await members(releaseTarget), 0);
    assert.equal(await members(mergeTarget), volume);
    await event(releaseTarget, 'merge');
    await analyzePerfTables(f.db.pool, stats, tables);

    await write('delete', () => f.request(f.admin, versions + '/' + mergeTarget, 'DELETE', {targetId: deleteTarget}));
    assert.equal(await members(mergeTarget), 0);
    assert.equal(await members(deleteTarget), volume);
    await event(mergeTarget, 'delete');

    await phase('done');
    const shipped = await write('Kanban release', () => f.request(f.admin, '/boards/' + board.id + '/release', 'POST', {
      name: 'Фактическая поставка ' + run,
    }));
    assert.equal(await members(deleteTarget), 0);
    assert.equal(await members(shipped.id), volume);
    await event(shipped.id, 'kanbanRelease');
    if (run < 3) await response(await f.request(f.admin, versions + '/' + shipped.id + '/unrelease', 'POST', {}), 200);
    source = shipped.id;
  }
});
