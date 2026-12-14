import assert from 'node:assert/strict';
import {AsyncLocalStorage} from 'node:async_hooks';
import {test, type TestContext} from 'node:test';
import {Client, type Pool, type PoolClient} from 'pg';
import type {Request, Response, NextFunction} from 'express';
import {mentionToken, type Issue, type IssueOptions, type IssuePatch} from '@taskcup/shared';
import {createApp} from '../src/bootstrap';
import {Database} from '../src/core';
import {issueFixture, response} from './issues-fixture';
import {perfIssues, perfProject} from './perf-datasets';
import {disablePerfAutoAnalyze} from './perf-stats';

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  'WAL Records'?: number;
  'WAL Bytes'?: number;
  Plans?: PlanNode[];
};
type Plan = {'Query Text': string; Plan: PlanNode; Triggers?: {'Trigger Name': string; Calls: number}[]};
type Statement = {sql: string; plans: Plan[]};
type Mode = 'single' | 'bulk';
type Fixture = Awaited<ReturnType<typeof issueFixture>>;
type CreationFields = Pick<IssuePatch, 'typeId' | 'parentId' | 'statusId'>;
type Scenario = {fields?: CreationFields; verify?: (issues: Issue[]) => void | Promise<void>; number?: number};
const largeTables = ['issues', 'query_documents', 'query_document_issue_rows', 'query_issue_substrings'];
const seed = perfIssues('CREATEPERF', 200_000, 20_000);
const dataset = {
  ...seed,
  name: 'createplans200000',
  sources: [...seed.sources, __filename],
  async build(pool: Parameters<typeof seed.build>[0]) {
    await disablePerfAutoAnalyze(pool, largeTables);
    await seed.build(pool);
  },
};
const buffers = (plan?: PlanNode) => (plan?.['Shared Hit Blocks'] ?? 0) + (plan?.['Shared Read Blocks'] ?? 0);
const compact = (sql: string) => sql.trim().replace(/\s+/g, ' ');
const scans = (plan: PlanNode): PlanNode[] => [plan, ...(plan.Plans ?? []).flatMap(scans)];

function profileRequests(t: TestContext) {
  const requests = new AsyncLocalStorage<Statement[]>();
  const captured: Statement[][] = [];
  const query = Client.prototype.query;
  Client.prototype.query = function (this: Client, ...args: unknown[]) {
    const [input] = args as [string | {text?: string}];
    const sql = typeof input === 'string' ? input : input?.text;
    const statements = requests.getStore();
    const run = () => (query as (...rest: unknown[]) => unknown).apply(this, args);
    if (!statements || !sql) return run();
    const statement: Statement = {sql, plans: []};
    statements.push(statement);
    const notice = ({message}: {message?: string}) => {
      if (!message) return;
      const start = message.indexOf('plan:\n');
      if (start < 0) return;
      const parsed = JSON.parse(message.slice(start + 'plan:\n'.length)) as Plan | [Plan];
      statement.plans.push(Array.isArray(parsed) ? parsed[0] : parsed);
    };
    const detach = () => this.off('notice', notice);
    this.on('notice', notice);
    const last = args.length - 1;
    const callback = args[last];
    if (typeof callback === 'function') {
      args[last] = (...result: unknown[]) => {
        detach();
        return callback(...result);
      };
      return run();
    }
    return (run() as Promise<unknown>).finally(detach);
  } as typeof query;
  t.after(() => { Client.prototype.query = query; });

  return {
    captured,
    async app() {
      const app = await createApp();
      const options = app.get(Database).pool.options as {onConnect?: (client: PoolClient) => Promise<void>};
      const connect = options.onConnect;
      options.onConnect = async client => {
        await connect?.(client);
        await client.query(`LOAD 'auto_explain';
          SET auto_explain.log_min_duration=0;
          SET auto_explain.log_analyze=on;
          SET auto_explain.log_timing=off;
          SET auto_explain.log_buffers=on;
          SET auto_explain.log_wal=on;
          SET auto_explain.log_triggers=on;
          SET auto_explain.log_nested_statements=on;
          SET auto_explain.log_format=json;
          SET auto_explain.log_level=notice;
          SET auto_explain.log_parameter_max_length=0`);
      };
      app.use((req: Request, _res: Response, next: NextFunction) => {
        if (req.method !== 'POST' || !['/issues', '/issue-ops/bulk-create'].some(path => req.path.endsWith(path))) return next();
        const statements: Statement[] = [];
        captured.push(statements);
        requests.run(statements, next);
      });
      return app;
    },
  };
}

function summarize(statements: Statement[]) {
  // An extended query inside BEGIN can report its plan when the next command
  // closes the unnamed portal. Match by SQL across the whole request.
  const plans = statements.flatMap(statement => statement.plans);
  const bySql = new Map<string, Plan[]>();
  for (const plan of plans) {
    const sql = compact(plan['Query Text']);
    const previous = bySql.get(sql);
    if (previous) previous.push(plan);
    else bySql.set(sql, [plan]);
  }
  const roots = new Set<Plan>();
  const entries = statements.map(({sql}) => {
    sql = compact(sql);
    const root = bySql.get(sql)?.shift();
    if (root) roots.add(root);
    return {sql, root};
  });
  return {
    queries: entries.length,
    buffers: entries.reduce((sum, {root}) => sum + buffers(root?.Plan), 0),
    wal: entries.reduce((sum, {root}) => sum + (root?.Plan['WAL Bytes'] ?? 0), 0),
    entries, nested: plans.filter(plan => !roots.has(plan)),
  };
}

async function issueWriteCounts(pool: Pool) {
  const connections = [];
  try {
    // Flush the stats of every connection that may have handled a create.
    const count = pool.totalCount;
    for (let index = 0; index < count; index++) connections.push(await pool.connect());
    for (const connection of connections) await connection.query('SELECT pg_stat_force_next_flush()');
  } finally {
    for (const connection of connections) connection.release();
  }
  const {rows: [counts]} = await pool.query<{updates: number; hot: number}>(`
    SELECT n_tup_upd::int AS updates,n_tup_hot_upd::int AS hot
    FROM pg_stat_user_tables WHERE relid='issues'::regclass`);
  return counts!;
}

async function submitIssues(f: Fixture, projectId: string, mode: Mode, titles: string[], fields: CreationFields) {
  const project = '/projects/' + projectId;
  if (mode === 'bulk') {
    const {items} = await response<{items: Issue[]}>(await f.request(f.member, project + '/issue-ops/bulk-create', 'POST', {titles, ...fields}), 201);
    return items;
  }
  const issues = [];
  for (const [index, title] of titles.entries()) {
    const body = index % 3 === 0 ? {title} : {
      title, description: index % 3 === 1 ? '' : 'Сверить накладную и номер терминала. '.repeat(24),
      labels: ['склад', 'доставка'], dueDate: '2026-12-17',
    };
    issues.push(await response<Issue>(await f.request(f.member, project + '/issues', 'POST', {...body, ...fields}), 201));
  }
  return issues;
}

const bulkVariants = {
  async parent(f: Fixture, path: string, options: IssueOptions) {
    const epic = await response<Issue>(await f.request(f.member, path + '/issues', 'POST', {
      title: 'Переоборудование склада', typeId: options.types.find(type => type.epic)!.id,
    }), 201);
    return {fields: {parentId: epic.id, typeId: options.types.find(type => type.isDefault)!.id},
      verify: (issues: Issue[]) => assert.ok(issues.every(issue => issue.parentId === epic.id)), number: epic.number};
  },
  async security(f: Fixture, path: string) {
    const {id} = await response<{id: string}>(await f.request(f.admin, path + '/permission-levels', 'POST', {
      name: 'Документы склада', principals: ['role:admin', 'role:member'],
    }), 201);
    await f.db.pool.query('UPDATE permission_levels SET is_default=true WHERE id=$1', [id]);
    return {async verify(issues: Issue[]) {
      const {rows} = await f.db.pool.query<{security_level_id: string}>(
        'SELECT security_level_id FROM issues WHERE id=ANY($1::uuid[])', [issues.map(issue => issue.id)],
      );
      assert.deepEqual(rows.map(row => row.security_level_id), issues.map(() => id));
    }};
  },
  async template(f: Fixture, path: string, options: IssueOptions) {
    const typeId = options.types.find(type => type.isDefault)!.id;
    const description = 'Сверить накладную с ' + mentionToken(f.admin.id) + '.\n\n- [ ] Проверить паллеты\n- [x] Сверить пломбы';
    await response(await f.request(f.admin, path + '/issue-ops/templates/' + typeId, 'PUT', {description}), 200);
    return {verify(issues: Issue[]) {
      for (const issue of issues) assert.deepEqual(issue.mentions?.map(({id}) => id), [f.admin.id]);
    }};
  },
};
type Variant = keyof typeof bulkVariants;

// Count client commands, including transaction setup and commit. PostgreSQL's nested
// statements are checked separately via auto_explain. The bulk overhead is paid once.
const bulkQueryBudgets: Record<Variant | 'plain', {first: number; additional: number}> = {
  plain: {first: 40, additional: 16},
  parent: {first: 48, additional: 23},
  security: {first: 41, additional: 17},
  template: {first: 47, additional: 22},
};

test('single and bulk issue creation stay within their SQL and plan budgets', async t => {
  const failures: string[] = [];
  const cases: {data?: typeof dataset; stats: string; mode: Mode; variant?: Variant | 'status'}[] =
    [undefined, dataset].flatMap(data => ['stale', 'fresh'].flatMap(stats => [
      {data, stats, mode: 'single'}, {data, stats, mode: 'bulk'},
      ...(data ? [{data, stats, mode: 'single' as const, variant: 'status' as const}] : []),
      ...(data ? (Object.keys(bulkVariants) as Variant[]).map(variant => ({data, stats, mode: 'bulk' as const, variant})) : []),
    ]));
  for (const {data, stats, mode, variant} of cases) {
    const label = `${mode}/${data ? '200k' : 'empty'}/${stats}${variant ? '/' + variant : ''}`;
    await t.test(label, async t => {
      const {app, captured} = profileRequests(t);
      const f = await issueFixture(t, app, data);
      const {pool} = f.db;
      const project = data ? await perfProject(pool, 'CREATEPERF') : {...f.main, lastNumber: 0};
      if (data) await pool.query("INSERT INTO project_members VALUES ($1,$2,'member')", [project.id, f.member.id]);
      let scenario: Scenario = {};
      if (variant) {
        await pool.query("INSERT INTO project_members VALUES ($1,$2,'admin')", [project.id, f.admin.id]);
        const path = '/projects/' + project.id;
        const options = await response<IssueOptions>(await f.request(f.admin, path + '/issue-options'), 200);
        if (variant === 'status') {
          const statusId = options.statuses.find(status => status.category === 'in_progress')!.id;
          scenario = {fields: {statusId}, verify(issues) {
            for (const issue of issues) assert.equal(issue.statusId, statusId);
          }};
        } else scenario = await bulkVariants[variant](f, path, options);
      }
      if (stats === 'fresh') await pool.query('ANALYZE');
      const createdIds: string[] = [];
      const eventIds: string[][] = scenario.fields?.parentId ? [[scenario.fields.parentId]] : [];
      let nextNumber = scenario.number ?? project.lastNumber;
      for (const count of [1, 49]) {
        const before = await issueWriteCounts(pool);
        captured.length = 0;
        const titles = Array.from({length: count}, (_, index) => 'Уточнить маршрут доставки · ' + (nextNumber + index + 1));
        const issues = await submitIssues(f, project.id, mode, titles, scenario.fields ?? {});
        assert.deepEqual(issues.map(({title}) => title), titles);
        await scenario.verify?.(issues);
        for (const issue of issues) {
          assert.equal(issue.key, project.key + '-' + ++nextNumber);
          createdIds.push(issue.id);
        }
        const bulk = mode === 'bulk';
        if (bulk) eventIds.push(issues.map(({id}) => id));
        else eventIds.push(...issues.map(({id}) => [id]));
        assert.equal(captured.length, bulk ? 1 : count);
        const samples = captured.map(summarize);
        const total = (field: 'queries' | 'buffers' | 'wal') => samples.reduce((sum, sample) => sum + sample[field], 0);
        const perIssue = (field: 'queries' | 'buffers' | 'wal') => (total(field) / count).toFixed(1);
        const metrics = `${label}/${count} queries=${perIssue('queries')} total=${total('queries')} buffers=${perIssue('buffers')} WAL bytes=${perIssue('wal')}`;
        t.diagnostic(metrics);
        const after = await issueWriteCounts(pool);
        t.diagnostic(`  issue updates=${after.updates - before.updates} HOT=${after.hot - before.hot}`);
        const sample = samples.at(-1)!;
        for (const {sql, root} of new Map(sample.entries.map(entry => [entry.sql, entry])).values()) {
          t.diagnostic(`  ${buffers(root?.Plan)} blocks: ${sql.slice(0, 170)}`);
          if (root) for (const node of scans(root.Plan)) {
            if (node['Relation Name'] && buffers(node) > 512)
              t.diagnostic(`    ${node['Relation Name']} via ${node['Index Name'] ?? node['Node Type']}: ${buffers(node)} blocks`);
          }
          for (const trigger of root?.Triggers ?? []) t.diagnostic(`    ${trigger.Calls} × ${trigger['Trigger Name']}`);
        }
        const nestedWrites = sample.nested.filter(plan => /^(INSERT|UPDATE|DELETE)\b/i.test(compact(plan['Query Text'])));
        for (const plan of new Map(nestedWrites.map(plan => [compact(plan['Query Text']), plan])).values())
          t.diagnostic(`  trigger/function write, ${buffers(plan.Plan)} blocks, ${plan.Plan['WAL Bytes'] ?? 0} WAL bytes: ${compact(plan['Query Text']).slice(0,170)}`);
        assert.equal(samples.flatMap(({entries}) => entries.filter(({sql, root}) => sql.includes('INSERT INTO issues(') && root)).length, count,
          'record live PostgreSQL plans including the issue insert');
        if (data) assert.ok(samples.every(({entries}) => entries.some(({root}) => root &&
          scans(root.Plan).some(node => node['Actual Loops'] && node['Index Name'] === 'issues_pkey'))),
          'issue hydration uses the primary key');
        const largeScans = new Set(samples.flatMap(({entries, nested}) =>
          [...entries.flatMap(({root}) => root ? [root] : []), ...nested].flatMap(plan => scans(plan.Plan))
            .filter(node => node['Actual Loops'] && largeTables.includes(node['Relation Name'] ?? '') &&
              (node['Node Type'] === 'Seq Scan' || (node['Node Type'].includes('Scan') && buffers(node) > 512)
                || (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0)
                + (node['Rows Removed by Index Recheck'] ?? 0)) * node['Actual Loops'] > count * 8))
            .map(node => `${node['Relation Name']} via ${node['Index Name'] ?? node['Node Type']}`)));
        if (data && largeScans.size) failures.push(`${label}/${count}: unbounded scans on ${[...largeScans].join(', ')}`);
        const {first, additional} = bulkQueryBudgets[!variant || variant === 'status' ? 'plain' : variant];
        const overBudget = samples.flatMap(({queries}, index) => {
          // A submitted description adds two commands for the renderer, even for an empty string.
          const single = variant === 'status' ? 51 : 40;
          const limit = bulk ? first + (count - 1) * additional : single + (index % 3 === 0 ? 0 : 2);
          return queries > limit ? [`${queries} > ${limit}`] : [];
        });
        if (overBudget.length) failures.push(`${metrics}: SQL commands ${[...new Set(overBudget)].join(', ')}`);
        if (data && count === 49 && total('buffers') / count > 2_000) failures.push(metrics);
        if (bulk && count === 49) {
          const last = issues.at(-1)!;
          assert.deepEqual(last, await response<Issue>(await f.request(f.member, '/issues/' + last.key), 200),
            'bulk returns the same issue details as the ordinary card');
        }
      }
      const {rows: events} = await pool.query<{ids: string[]}>(`
        SELECT CASE WHEN type='issue.created' THEN jsonb_build_array(payload->>'issueId') ELSE payload->'issueIds' END AS ids
        FROM outbox_events WHERE type IN ('issue.created','issue-ops.bulk.created')
        AND payload->>'projectId'=$1 ORDER BY writer_xid,position`, [project.id]);
      assert.deepEqual(events.map(({ids}) => ids), eventIds, 'committed create events preserve issue number order');
      const {rows: [watchers]} = await pool.query<{count: number}>(`
        SELECT count(*)::int AS count FROM issues i JOIN issue_watchers w ON w.issue_id=i.id
        WHERE i.id=ANY($1::uuid[]) AND i.watchers_count=1 AND w.user_id=$2`, [createdIds, f.member.id]);
      assert.equal(watchers!.count, createdIds.length);
    });
  }
  assert.deepEqual(failures, [], 'creation exceeds its SQL or plan budget');
});
