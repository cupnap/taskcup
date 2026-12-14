import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {Pool} from 'pg';
import {migrate} from '../src/migrate';
import {activeSubtaskHistory} from '../src/modules/boards/overview-history';
import {completeMigrationBackfills} from './backfill-fixture';
import {overviewDataset} from './boards-overview-fixture';

// The history InitPlan from the previous release, run on the same heap before the upgrade.
const baseHistory = `SELECT h.issue_id FROM board_sprints s JOIN board_sprint_history h ON h.sprint_id=s.id
  WHERE s.status='active' AND s.deleted_at IS NULL AND h.left_at IS NULL AND h.subtask`;

type Plan = {
  'Node Type': string; 'Relation Name'?: string; 'Index Name'?: string; 'Index Cond'?: string; 'Actual Loops': number;
  'Shared Hit Blocks'?: number; 'Shared Read Blocks'?: number; Plans?: Plan[];
};
const blocks = (plan: Plan) => (plan['Shared Hit Blocks'] ?? 0) + (plan['Shared Read Blocks'] ?? 0);
function nodes(plan: Plan): Plan[] { return [plan, ...(plan.Plans ?? []).flatMap(nodes)]; }

async function historyPlan(pool: Pool, lookup: string) {
  const {rows: [row]} = await pool.query<{'QUERY PLAN': [{Plan: Plan}]}>(
    'EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, SUMMARY OFF, FORMAT JSON) SELECT ARRAY(' + lookup + ')',
  );
  const plan = row!['QUERY PLAN'][0].Plan;
  const scans = nodes(plan).filter(node => node['Relation Name'] === 'board_sprint_history' ||
    node['Index Name']?.startsWith('board_sprint_history') || node['Index Name']?.startsWith('board_sprints_history') ||
    node['Index Name']?.startsWith('board_open_subtasks'));
  return {buffers: blocks(plan), scans: scans.map(node => ({
    type: node['Node Type'], index: node['Index Name'], condition: node['Index Cond'],
    loops: node['Actual Loops'], buffers: blocks(node),
  }))};
}

test('upgraded Scrum fallback bounds history reads by the paired previous plan', async t => {
  const source = new URL(process.env.DATABASE_URL!);
  assert.match(source.pathname, /_test$/);
  const admin = new Pool({connectionString: source.href});
  const suffix = randomUUID().replaceAll('-', '');
  const baseName = 'taskcup_overview_base_' + suffix;
  const nextName = 'taskcup_overview_next_' + suffix;
  const url = (name: string) => new URL('/' + name, source);
  const connect = (name: string) => new Pool({connectionString: url(name).href, options: '-c transaction_timeout=15min'});
  t.after(async () => {
    try {
      await admin.query('DROP DATABASE IF EXISTS ' + nextName + ' WITH (FORCE)');
      await admin.query('DROP DATABASE IF EXISTS ' + baseName + ' WITH (FORCE)');
    } finally { await admin.end(); }
  });
  await admin.query('CREATE DATABASE ' + baseName);
  const fixture = connect(baseName);
  try {
    await migrate(fixture, '4149');
    await overviewDataset.build(fixture);
  } finally { await fixture.end(); }
  await admin.query('CREATE DATABASE ' + nextName + ' TEMPLATE ' + baseName);
  const base = connect(baseName);
  const upgraded = connect(nextName);
  try {
    await migrate(upgraded);
    await completeMigrationBackfills(url(nextName), 1000);
    await upgraded.query('TRUNCATE board_issue_counts, board_issue_count_initialized, board_issue_count_ready');
    const failures: string[] = [];
    for (const mode of ['stale', 'fresh']) {
      if (mode === 'fresh') {
        await base.query('ANALYZE board_sprint_history, board_sprints');
        await upgraded.query('ANALYZE board_sprint_history, board_sprints');
      }
      const before = await historyPlan(base, baseHistory);
      const after = await historyPlan(upgraded, activeSubtaskHistory);
      t.diagnostic(mode + ' previous ' + JSON.stringify(before));
      t.diagnostic(mode + ' upgraded ' + JSON.stringify(after));
      if (after.buffers > before.buffers) failures.push(`${mode}: ${before.buffers} → ${after.buffers} history buffers`);
      if (!after.scans.some(({condition}) => condition?.includes('sprint_id')) || after.scans.some(({type, index, condition}) =>
        type === 'Seq Scan' || index && !condition?.includes('sprint_id')))
        failures.push(mode + ': history was not read by sprint key');
    }
    const {rows: expected} = await base.query<{issue_id: string}>(baseHistory);
    const {rows: actual} = await upgraded.query<{issue_id: string}>(activeSubtaskHistory);
    assert.ok(expected.length > 300, 'fixture must contain active sprint subtasks');
    assert.deepEqual(actual.map(row => row.issue_id).sort(), expected.map(row => row.issue_id).sort());
    assert.deepEqual(failures, []);
  } finally {
    await base.end();
    await upgraded.end();
  }
});
