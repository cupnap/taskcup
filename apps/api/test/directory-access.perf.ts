import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import {sessionCookie, tokenHash} from '../src/core';
import {createTestServer, type TestDataset} from './harness';
import {perfSources} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';
import {seedPerfIssues} from '../src/seed-perf';

const key = 'PDIR';
const count = 200_000;
const assignedToNightShift = Math.floor(count / 3);
const tables = ['issues', 'query_documents'];
const dataset: TestDataset = {
  name: 'admission',
  sources: [__filename, ...perfSources],
  async build(pool) {
    await disablePerfAutoAnalyze(pool, tables);
    const {id, ownerId} = await seedPerfIssues(pool, key, count, {analyze: false});
    await pool.query("INSERT INTO users(email,name) VALUES('night-shift@example.test','Менеджер Перевозок')");
    await pool.query(`WITH groups AS (
      INSERT INTO permission_groups(name,directory_product_access)
      VALUES ('Дежурные склада',true),('Основная смена',false) RETURNING id,directory_product_access
    ), aliases AS (
      INSERT INTO permission_group_aliases(name,group_id)
      SELECT 'Ночная смена',id FROM groups WHERE NOT directory_product_access
    ) INSERT INTO permission_group_members(group_id,user_id)
      SELECT id,$1 FROM groups`, [ownerId]);
    await pool.query(`UPDATE issues SET assignee_id=(SELECT id FROM users WHERE email='night-shift@example.test')
      WHERE number%3=0`);
    await pool.query('UPDATE directory_policy SET product_access_required=true');
    await pool.query(`WITH guest AS (
      INSERT INTO users(email,name) VALUES('directory-visitor@example.test','Валерия Ветрова') RETURNING id
    ) INSERT INTO policy_guests(user_id,project_id) SELECT guest.id,$1 FROM guest`, [id]);
    await pool.query('UPDATE policy_settings SET anonymous=true');
    await pool.query(`UPDATE permission_rules SET principals=array_append(principals,'anyone')
      WHERE action IN ('project.view','issue.view')`);
  },
};

const warmup = 4;
const sampleCount = 20;
function percentile(values: number[]) {
  return values.sort((left, right) => left - right)[Math.ceil(values.length * 0.95) - 1]!;
}

for (const mode of perfStatsModes()) test('product group admission preserves list, card and TQL budgets on 200,000 issues (' + mode + ')', async t => {
  for (let run = 1; run <= 3; run++) {
    await t.test('sample ' + run, async t => {
      const f = await createTestServer(undefined, dataset);
      try {
        await analyzePerfTables(f.db.pool, mode, tables);
        const {rows: [project]} = await f.db.pool.query<{id: string; volume: number}>(`
          SELECT p.id,(SELECT count(*)::int FROM issues i WHERE i.project_id=p.id) AS volume
          FROM projects p WHERE p.key=$1`, [key]);
        assert.equal(project?.volume, count);
        async function session(email: string) {
          const secret = randomBytes(32).toString('hex');
          const created = await f.db.pool.query(`INSERT INTO sessions(user_id,token_hash,expires_at)
            SELECT id,$2,now()+interval '1 hour' FROM users WHERE email=$1`, [email, tokenHash(secret)]);
          assert.equal(created.rowCount, 1);
          return {cookie: sessionCookie + '=' + secret};
        }
        const owner = await session('perf@taskcup.test');
        const guest = await session('directory-visitor@example.test');
        const search = (predicate: string) =>
          '/query/search?' + new URLSearchParams({q: 'project = ' + key + ' AND ' + predicate, limit: '50'});
        const list = '/projects/' + project.id + '/issues?limit=50';
        const searches = [
          {label:'search', headers:owner, url:search('assignee NOT IN (membersOf("Ночная смена")) ORDER BY rank'), hits:assignedToNightShift},
          {label:'public assignee', url:search('assignee = "Менеджер Перевозок" ORDER BY assignee'), hits:assignedToNightShift},
          {label:'public exclusion', url:search('assignee != "Менеджер Перевозок" ORDER BY assignee'), hits:count-assignedToNightShift},
          {label:'guest reporter', headers:guest, url:search('reporter = "Инспектор Накладных" ORDER BY reporter'), hits:count},
        ];
        const samples = new Map<string, number[]>();

        for (let n = 0; n < warmup + sampleCount; n++) {
          const issueKey = key + '-' + (1 + n * 8119);
          const routes = [{label:'list', url:list, headers:owner}, {label:'card', url:'/issues/' + issueKey, headers:owner}, ...searches];
          for (const route of routes) {
            const start = performance.now();
            const response = await fetch(f.base + route.url, {headers:route.headers});
            const data = await response.json() as {items?: unknown[]; key?: string; count?: number; nextCursor?: string};
            const elapsed = performance.now() - start;
            assert.equal(response.status, 200, route.label + ' ' + JSON.stringify(data));
            if (route.label === 'card') assert.equal(data.key, issueKey);
            else {
              assert.equal(data.items?.length, 50);
              assert.ok(data.nextCursor);
            }
            if ('hits' in route) assert.equal(data.count, route.hits, route.label);
            if (n >= warmup) {
              const previous = samples.get(route.label) ?? [];
              previous.push(elapsed);
              samples.set(route.label, previous);
            }
          }
        }
        for (const [label, values] of samples) {
          const p95 = percentile(values);
          t.diagnostic(`200,000 issues; ${label} p95 ${p95.toFixed(2)} ms`);
          assert.ok(p95 < (label === 'card' ? 100 : 300), label + ' p95=' + p95.toFixed(2));
        }
      } finally {
        await f.close();
      }
    });
  }
});
