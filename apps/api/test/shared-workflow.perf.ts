import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import type {Issue, SharedWorkflowMigration, WorkflowState} from '@taskcup/shared';
import type {TestDataset} from './harness';
import {issueFixture, response} from './issues-fixture';
import {perfSources} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const size = 200_000;
const key = 'MOVES';
const schemes = '/admin/workflow-schemes';
const tables = ['issues', 'issue_history', 'permission_levels'];
const dataset: TestDataset = {
  name: 'sharedworkflow200k',
  sources: [__filename, ...perfSources],
  async build(pool) {
    await disablePerfAutoAnalyze(pool, tables);
    const owner = (await pool.query<{id: string}>(
      "INSERT INTO users(name,email) VALUES('Лариса Терентьева','owner-moves@example.test') RETURNING id",
    )).rows[0]!.id;
    const project = (await pool.query<{id: string}>(
      'INSERT INTO projects(key,name,lead_id) VALUES($1,$2,$3) RETURNING id', [key, 'График складских работ', owner],
    )).rows[0]!.id;
    const levels = (await pool.query<{id: string}>(
      `INSERT INTO permission_levels(project_id,name,principals) VALUES
       ($1,'Доступ к накладным',ARRAY['role:admin','role:member']),
       ($1,'Складская документация',ARRAY['role:admin','role:member']) RETURNING id`, [project],
    )).rows;
    await pool.query(
      `INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id,security_level_id)
       SELECT $1,n,'Проверить накладную и маркировку № ' || n,t.id,s.id,r.id,$2,
         CASE WHEN n%4=0 THEN $4::uuid ELSE $5::uuid END
       FROM generate_series(1,$3) n
       JOIN issue_types t ON t.project_id=$1 AND t.is_default
       JOIN issue_statuses s ON s.project_id=$1 AND s.category='in_progress'
       JOIN project_issue_priorities r ON r.project_id=$1 AND r.is_default`,
      [project, owner, size, levels[0]!.id, levels[1]!.id],
    );
    await pool.query('UPDATE issue_counters SET last_number=$2 WHERE project_id=$1', [project, size]);
  },
};

const p95 = (samples: number[]) => samples.sort((a,b) => a-b)[Math.ceil(samples.length*0.95)-1]!;
for (const mode of perfStatsModes()) test('shared workflow transfers 200,000 statuses with available writes and issue search (' + mode + ')', async t => {
  for (let iteration = 1; iteration <= 3; iteration++) await t.test('run ' + iteration, async sample => {
    const f = await issueFixture(sample, undefined, dataset);
    const {rows: [project]} = await f.db.pool.query<{id: string}>('SELECT id FROM projects WHERE key=$1', [key]);
    await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
    await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin'),($1,$3,'member')", [project!.id, f.admin.id, f.member.id]);
    await analyzePerfTables(f.db.pool, mode, tables);
    const path = '/projects/' + project!.id;
    const {live} = await response<WorkflowState>(await f.request(f.admin, path + '/workflow'), 200);
    const todo = live.statuses.find(status => status.category === 'todo')!;
    const old = live.statuses.find(status => status.category === 'in_progress')!;
    const done = live.statuses.find(status => status.category === 'done')!;
    const scheme = await response<{id: string; version: number}>(await f.request(f.admin, schemes, 'POST',
      {name: 'Работа склада', description: '', scheme: live}), 201);
    const actor = f.admin;
    const status = async (id: string) =>
      response<SharedWorkflowMigration>(await f.request(actor, schemes + '/migrations/' + id), 200);
    async function wait(id: string) {
      for (let attempt=0; attempt < 1200; attempt++) {
        const job = await status(id);
        assert.notEqual(job.state, 'failed');
        if (job.state === 'completed') return job;
        await delay(50);
      }
      assert.fail('Migration exceeded a minute');
    }
    const attached = await response<{migrationId: string}>(await f.request(actor, path + '/workflow/scheme', 'PUT', {schemeId: scheme.id}), 202);
    await wait(attached.migrationId);
    live.statuses = live.statuses.filter(status => status.id !== old.id);
    const flow = live.workflows[0]!;
    flow.statusIds = flow.statusIds.filter(id => id !== old.id);
    flow.transitions = flow.transitions.filter(edge => edge.to !== old.id);
    const draft = await response<{version: number}>(await f.request(actor, schemes + '/' + scheme.id + '/draft', 'PUT',
      {version: scheme.version, scheme: live}), 200);
    const start = performance.now();
    const {migrationId} = await response<{migrationId: string}>(await f.request(actor, schemes + '/' + scheme.id + '/publish', 'POST',
      {version: draft.version, moves: {[old.id]: todo.id}}), 202);
    const queued = performance.now() - start;
    const times = {create: [] as number[], edit: [] as number[], list: [] as number[], card: [] as number[], search: [] as number[]};
    const measure = async <T>(kind: keyof typeof times, request: Promise<Response>, expected: number, start: number) => {
      const value = await response<T>(await request, expected);
      times[kind].push(performance.now() - start);
      return value;
    };
    for (let index=0; index<25; index++) {
      const job = await status(migrationId);
      assert.notEqual(job.state, 'completed', 'measure writes while transfer is active');
      const beginCreate = performance.now();
      const created = await measure<Issue>('create', f.request(f.member, path + '/issues', 'POST',
        {title: 'Принять палету и оформить документы ' + index}), 201, beginCreate);
      assert.equal(created.statusId, todo.id);
      const beginEdit = performance.now();
      const edited = await measure<Issue>('edit', f.request(f.member, '/issues/' + created.key, 'PATCH',
        {statusId: done.id}), 200, beginEdit);
      assert.equal(edited.statusId, done.id);
    }
    const transfer = await wait(migrationId);
    assert.equal(transfer.processed, size);
    const moved = await f.db.pool.query<{moved: number; history: number}>(
      `SELECT (SELECT count(*)::int FROM issues WHERE project_id=$1 AND status_id=$2 AND number<=$3) AS moved,
       (SELECT count(*)::int FROM issue_history WHERE field='statusId' AND old_value=to_jsonb($4::text)) AS history`,
      [project!.id, todo.id, size, old.id],
    );
    assert.deepEqual(moved.rows, [{moved: size, history: size}]);
    const duration = performance.now() - start;
    for (let index=0; index<25; index++) {
      const list = performance.now();
      await measure('list', f.request(f.member, path + '/issues?limit=50'), 200, list);
      const card = performance.now();
      await measure('card', f.request(f.member, '/issues/' + key + '-' + (1 + index * 773)), 200, card);
      const query = new URLSearchParams({
        q: `project = ${key} AND level != "Доступ к накладным" ORDER BY level ASC, rank DESC`, limit: '50',
      });
      const search = performance.now();
      const results = await measure<{count: number; items: unknown[]}>('search', f.request(f.member, '/query/search?' + query), 200, search);
      assert.equal(results.count, 150_000);
      assert.equal(results.items.length, 50);
      if (index < 5) {
        times.list.pop();
        times.card.pop();
        times.search.pop();
      }
    }
    const metrics = Object.fromEntries(Object.entries(times).map(([name, values]) => [name, p95(values)]));
    sample.diagnostic('200,000 issues, queued ' + queued.toFixed(1) + ' ms, transfer ' + duration.toFixed(1) + ' ms, HTTP p95 ' + JSON.stringify(metrics));
    for (const [name, ms] of Object.entries(metrics)) assert.ok(ms < (name === 'card' ? 100 : 300), name + ' exceeded budget: ' + ms);
  });
});
