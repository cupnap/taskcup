import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Client} from 'pg';
import {issueFixture, response} from './issues-fixture';
import {disablePerfAutoAnalyze} from './perf-stats';

// The session load reads the profile on every page open, and the shortcut toggles write it. Both stay on the
// primary key of users with or without statistics after a bulk insert of accounts. Add each new profile read here.
const accounts = 60_000;
const statementLimit = 12;

type PlanNode = {'Node Type': string; 'Relation Name'?: string; 'Index Name'?: string; Plans?: PlanNode[]};

function userScans(node: PlanNode): string[] {
  const own = node['Relation Name'] === 'users' && node['Node Type'] !== 'ModifyTable' ? [node['Node Type'] + (node['Index Name'] ? ' ' + node['Index Name'] : '')] : [];
  return [...own, ...(node.Plans ?? []).flatMap(userScans)];
}

test('profile reads and preference writes use the users primary key in both statistics modes', async t => {
  const f = await issueFixture(t);
  const {pool} = f.db;
  await disablePerfAutoAnalyze(pool, ['users']);
  await pool.query(`INSERT INTO users(name,email,language,theme,keyboard_shortcuts,increased_contrast)
    SELECT 'Сотрудник склада № '||g, 'sotrudnik-'||g||'@example.test', CASE WHEN g%3=0 THEN 'en' ELSE 'ru' END,
      (ARRAY['system','light','dark'])[g%3+1], g%7<>0, g%11=0
    FROM generate_series(1,$1::int) g`, [accounts]);

  const statements: {text: string; values: unknown[]}[] = [];
  const query = Client.prototype.query;
  let recording = false;
  Client.prototype.query = function (this: Client, ...args: unknown[]) {
    const [config, values] = args as [string | {text?: string; values?: unknown[]}, unknown[] | undefined];
    const text = typeof config === 'string' ? config : config?.text;
    if (recording && text && /^\s*(SELECT|WITH|UPDATE)\b/i.test(text) && /\busers\b/.test(text))
      statements.push({text, values: (typeof config === 'string' ? values : config.values) ?? values ?? []});
    return (query as (...rest: unknown[]) => unknown).apply(this, args);
  } as typeof query;
  t.after(() => { Client.prototype.query = query; });

  const failures: string[] = [];
  for (const mode of ['stale', 'fresh'] as const) {
    if (mode === 'fresh') await pool.query('ANALYZE users');
    for (const [name, method, body] of [
      ['profile', 'GET', undefined],
      ['preferences', 'PATCH', {keyboardShortcuts: false, increasedContrast: true}],
      ['legacy import', 'PATCH', {legacyKeyboardPreferences: {keyboardShortcuts: false, increasedContrast: true}}],
    ] as const) {
      statements.length = 0;
      recording = true;
      await response(await f.request(f.member, '/profile', method, body), 200);
      recording = false;
      assert.ok(statements.length, mode + ' ' + name + ' read users');
      if (statements.length > statementLimit) failures.push(`${mode} ${name}: ${statements.length} statements read users`);
      const profileScans: string[] = [];
      for (const {text, values} of statements) {
        const {rows: [plan]} = await pool.query<{'QUERY PLAN': [{Plan: PlanNode}]}>('EXPLAIN (FORMAT JSON) ' + text, values);
        const scans = userScans(plan!['QUERY PLAN'][0]!.Plan);
        profileScans.push(...scans);
        const unexpected = scans.filter(scan => !scan.endsWith(' users_pkey'));
        if (unexpected.length) failures.push(`${mode} ${name}: ${unexpected.join(', ')} in ${text.replace(/\s+/g, ' ').slice(0, 160)}`);
      }
      assert.ok(profileScans.length, mode + ' ' + name + ' plans access users');
    }
  }
  assert.deepEqual(failures, []);
});
