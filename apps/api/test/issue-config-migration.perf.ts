import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {Issue, IssueConfigProject, IssueOptions} from '@taskcup/shared';
import {Pool} from 'pg';
import {seedPerfIssues} from '../src/seed-perf';
import {issueConfigRoot, waitForIssueConfigMigration} from './fixtures/issue-config-migration';
import {issueFixture, response} from './issues-fixture';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const issueCount = 200_000;
const tables = ['issues', 'issue_history', 'customfield_values', 'issue_config_migrations'];
type Fixture = Awaited<ReturnType<typeof issueFixture>>;
type Stats = ReturnType<typeof perfStatsModes>[number];

function percentile95(timings: number[]) {
  return timings.sort((a, b) => a - b)[Math.ceil(timings.length * 0.95) - 1]!;
}

async function measure(t: TestContext, f: Fixture, otherIssue: Issue, label: string, code: number, start: () => Promise<Response>) {
  const started = performance.now();
  let finished = false;
  const times: [number[], number[]] = [[], []];
  const writes = times.map(async (timings, index) => {
    for (let n = 1; !finished; n++) {
      const before = performance.now();
      const title = 'Уточнить приёмку груза на соседнем складе ' + n;
      if (index === 0) await response(await f.request(f.member, f.list, 'POST', {title}), 201);
      else await response(await f.request(f.member, '/issues/' + otherIssue.key, 'PATCH', {title}), 200);
      timings.push(performance.now() - before);
      await delay(20);
    }
  });
  const writerResults = Promise.allSettled(writes);
  try {
    const {migrationId} = await response<{migrationId: string}>(await start(), code);
    assert.ok(migrationId);
    const queuedMs = performance.now() - started;
    const job = await waitForIssueConfigMigration(f, migrationId, f.admin);
    assert.deepEqual([job.processed, job.total], [issueCount, issueCount]);
    const elapsed = performance.now() - started;
    t.diagnostic(label + ' | accepted ' + queuedMs.toFixed(1) + ' ms | moved ' + job.processed + ' in ' + elapsed.toFixed(1) + ' ms');
  } finally {
    finished = true;
    for (const write of await writerResults)
      if (write.status === 'rejected') throw write.reason;
  }
  const [creates, patches] = times;
  assert.ok(creates.length >= 30 && patches.length >= 30, 'both writers must run for the duration of the migration');
  const create95 = percentile95(creates);
  const patch95 = percentile95(patches);
  t.diagnostic(label + ' | create p95 ' + create95.toFixed(1) + ' ms (' + creates.length +
    ') | patch p95 ' + patch95.toFixed(1) + ' ms (' + patches.length + ')');
  assert.ok(create95 < 300, label + ': create must meet the 300 ms budget');
  assert.ok(patch95 < 300, label + ': patch must meet the 300 ms budget');
}

async function verifyTransfer(
  f: Fixture, projectId: string, field: 'priorityId' | 'typeId' | 'resolution', after: string, type: string, eventId: string,
) {
  const result = await f.db.pool.query<{history: number; issues: number; events: number}>(
    `SELECT
      (SELECT count(*)::int FROM issue_history h JOIN issues i ON i.id=h.issue_id
         WHERE i.project_id=$1 AND h.field=$2 AND h.new_value=to_jsonb($3::text)) AS history,
      (SELECT count(DISTINCT h.issue_id)::int FROM issue_history h JOIN issues i ON i.id=h.issue_id
         WHERE i.project_id=$1 AND h.field=$2 AND h.new_value=to_jsonb($3::text)) AS issues,
      (SELECT count(*)::int FROM outbox_events WHERE type=$4 AND
         coalesce(payload->>'projectId',payload->>'configurationId')=$5 AND
         coalesce(payload->>'operation','deleted')='deleted') AS events`,
    [projectId, field, after, type, eventId],
  );
  assert.deepEqual(result.rows, [{history: issueCount, issues: issueCount, events: 1}]);
}

async function run(t: TestContext, mode: Stats, iteration: number) {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const otherIssue = await response<Issue>(await f.request(f.member, f.list, 'POST',
    {title: 'Переоформить пропуск на соседнем складе'}), 201);
  await disablePerfAutoAnalyze(f.db.pool, tables);
  const pool = new Pool({connectionString: process.env.DATABASE_URL});
  try {
    const project = await seedPerfIssues(pool, 'PERF', 0, {analyze: false});
    await pool.query("INSERT INTO project_members VALUES($1,$2,'admin')", [project.id, f.admin.id]);
    const path = '/projects/' + project.id;
    const config = await response<IssueConfigProject>(await f.request(f.admin, path + '/issue-config'), 200);
    const before = await response<IssueOptions>(await f.request(f.admin, path + '/issue-options'), 200);
    const story = before.types.find(type => type.name === 'История')!;
    const task = before.types.find(type => type.name === 'Задача')!;
    const bug = before.types.find(type => type.name === 'Баг')!;
    const source = before.priorities.find(priority => priority.name === 'Высокий')!;
    const target = before.priorities.find(priority => priority.name === 'Низкий')!;
    const done = before.resolutions!.find(resolution => resolution.legacyKey === 'done')!;
    const wontDo = before.resolutions!.find(resolution => resolution.legacyKey === 'wont_do')!;
    const finishedStatus = before.statuses.find(status => status.category === 'done')!;
    const seeded = await seedPerfIssues(pool, 'PERF', issueCount, {analyze: false, issueValues: {
      typeId: story.id, statusId: finishedStatus.id, priorityId: source.id, resolutionId: done.id,
    }});
    assert.equal(seeded.lastNumber, issueCount);
    await analyzePerfTables(f.db.pool, mode, tables);
    const tag = mode + ' run ' + iteration;

    const retire = (kind: string, id: string, replacementId: string) => f.request(f.admin, issueConfigRoot + '/' + kind + '/' + id +
      '?' + new URLSearchParams({replacementId}), 'DELETE');
    const expectCatalogue = (field: 'priorityId' | 'typeId' | 'resolution', dest: string, sourceId: string) =>
      verifyTransfer(f, project.id, field, dest, 'issue-config.catalogue.changed', sourceId);
    await measure(t, f, otherIssue, tag + ' · priority retirement', 202, () => retire('priorities', source.id, target.id));
    await expectCatalogue('priorityId', target.id, source.id);
    await analyzePerfTables(f.db.pool, mode, tables);
    await measure(t, f, otherIssue, tag + ' · type retirement', 202, () => retire('types', story.catalogueId!, task.catalogueId!));
    await expectCatalogue('typeId', task.id, story.catalogueId!);
    await analyzePerfTables(f.db.pool, mode, tables);
    await measure(t, f, otherIssue, tag + ' · resolution retirement', 202, () => retire('resolutions', done.id, wontDo.id));
    await expectCatalogue('resolution', 'wont_do', done.id);

    const {id: fieldId} = await response<{id: string}>(await f.request(f.admin, path + '/custom-fields', 'POST', {
      name: 'Участок хранения партии', kind: 'text', typeIds: [bug.id], required: true, defaultValue: 'Склад «Юг»',
    }), 201);
    const scheme = await response<{id: string}>(await f.request(f.admin, issueConfigRoot + '/type-schemes', 'POST', {
      name: 'Проверка инцидентов приёмки', memberIds: [bug.catalogueId], defaultId: bug.catalogueId,
    }), 201);
    await analyzePerfTables(f.db.pool, mode, tables);
    await measure(t, f, otherIssue, tag + ' · project scheme replacement', 200, () => f.request(f.admin, path + '/issue-config', 'PUT', {
      typeSchemeId: scheme.id, prioritySchemeId: config.prioritySchemeId,
      typeReplacements: {[task.catalogueId!]: bug.catalogueId},
    }));
    await verifyTransfer(f, project.id, 'typeId', bug.id, 'issue-config.project.changed', project.id);
    const moved = await pool.query(`SELECT count(*)::int AS count FROM issues i JOIN customfield_values v ON v.issue_id=i.id
      WHERE i.project_id=$1 AND i.type_id=$2 AND v.field_id=$3 AND v.text_value='Склад «Юг»'`, [project.id, bug.id, fieldId]);
    assert.deepEqual(moved.rows, [{count: issueCount}]);
  } finally {
    await pool.end();
  }
}

for (const mode of perfStatsModes()) {
  for (let iteration = 1; iteration <= 3; iteration++) {
    test(mode + ' run ' + iteration + ': migrate 200,000 issues while creating and editing issues in another project',
      {timeout: 900_000}, t => run(t, mode, iteration));
  }
}
