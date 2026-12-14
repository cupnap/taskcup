// @dataset-cache
import assert from 'node:assert/strict';
import {AsyncLocalStorage} from 'node:async_hooks';
import {test} from 'node:test';
import {Client} from 'pg';
import {Observable} from 'rxjs';
import type {Board, BoardIssue, BoardMoveResult, Page} from '@taskcup/shared';
import {createApp} from '../src/bootstrap';
import {issueFixture, response} from './issues-fixture';
import {perfIssues, perfProject} from './perf-datasets';

type Statement = {text: string; values: unknown[]};
type Plan = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  'Plan Rows'?: number;
  'Total Cost'?: number;
  Plans?: Plan[];
};

function planNodes(plan: Plan): Plan[] {
  return [plan, ...(plan.Plans ?? []).flatMap(planNodes)];
}

test('column edge rank uses indexed issue lookups and bounded queries with stale and fresh statistics', async t => {
  const key = 'RANKPLAN';
  const requestStatements = new AsyncLocalStorage<Statement[]>();
  let recording: Statement[] | undefined;
  const f = await issueFixture(t, async () => {
    const app = await createApp();
    app.useGlobalInterceptors({
      intercept(_context, next) {
        const captured = recording;
        return captured
          ? new Observable(subscriber => requestStatements.run(captured, () => next.handle().subscribe(subscriber)))
          : next.handle();
      },
    });
    return app;
  }, perfIssues(key, 200_000));
  const {pool} = f.db;
  const project = await perfProject(pool, key);
  await pool.query("INSERT INTO project_members VALUES ($1,$2,'admin')", [project.id, f.admin.id]);
  const board = await response<Board>(await f.request(f.admin, '/projects/' + project.id + '/boards', 'POST',
    {name: 'Операции с поставками и возвратами', kind: 'kanban'}), 201);
  const path = '/boards/' + board.id;
  const column = board.columns.find(item => !item.backlog && item.statusIds.length === 1);
  assert.ok(column);

  const query = Client.prototype.query;
  Client.prototype.query = function (this: Client, ...args: unknown[]) {
    const [config, values] = args as [string | {text?: string; values?: unknown[]}, unknown[] | undefined];
    const text = typeof config === 'string' ? config : config?.text;
    const statements = requestStatements.getStore();
    if (statements && text && /\bissues\b/i.test(text) && /^\s*(SELECT|WITH|UPDATE)\b/i.test(text)) {
      statements.push({text, values: (typeof config === 'string' ? values : config.values) ?? values ?? []});
    }
    return (query as (...rest: unknown[]) => unknown).apply(this, args);
  } as typeof query;
  t.after(() => {Client.prototype.query = query;});

  async function capture<T>(work: () => Promise<T>) {
    const captured: Statement[] = [];
    recording = captured;
    try {
      return {result: await work(), captured};
    } finally {
      recording = undefined;
    }
  }

  async function explain(captured: Statement[]) {
    const plans: Plan[][] = [];
    for (const {text, values} of captured) {
      const {rows: [row]} = await pool.query<{'QUERY PLAN': [{Plan: Plan}]}>(`EXPLAIN (FORMAT JSON) ${text}`, values);
      const nodes = planNodes(row!['QUERY PLAN'][0]!.Plan);
      assert.ok(!nodes.some(node => node['Relation Name'] === 'issues' && node['Node Type'] === 'Seq Scan'),
        'Sequential issue scan in ' + text.replace(/\s+/g, ' ').slice(0, 180));
      plans.push(nodes);
    }
    return plans;
  }

  for (const stats of ['stale', 'fresh']) {
    await t.test(stats, async () => {
      if (stats === 'fresh') await pool.query('ANALYZE issues');
      const {result: page, captured: reads} = await capture(async () => response<Page<BoardIssue>>(
        await f.request(f.admin, path + '/cards?view=board&columnId=' + column.id), 200));
      assert.ok(page.nextCursor && page.items.length === 50);
      const pageSql = reads.filter(statement => statement.text.includes('candidates AS'));
      assert.equal(pageSql.length, 1);
      const [pagePlan] = await explain(pageSql);
      assert.ok(pagePlan);
      assert.ok(pagePlan.some(node => node['Index Name']?.startsWith('issues_kanban_column_rank_page')),
        'Expected the column rank index. Issue access: ' + JSON.stringify(pagePlan.filter(node => node['Relation Name'] === 'issues').map(node =>
          [node['Node Type'], node['Index Name'], node['Index Cond'], node['Plan Rows'], node['Total Cost']])));
      assert.ok(!pagePlan.some(node => node['Node Type'] === 'Sort'), 'The column edge should stream in rank order');
      const {result: next, captured: seeks} = await capture(async () => response<Page<BoardIssue>>(
        await f.request(f.admin, path + '/cards?view=board&columnId=' + column.id +
          '&cursor=' + encodeURIComponent(page.nextCursor!)), 200));
      assert.equal(next.items.length,50);
      assert.ok(next.items.every(item => item.rank > page.items.at(-1)!.rank));
      const [seekPlan] = await explain(seeks.filter(statement => statement.text.includes('candidates AS')));
      assert.ok(seekPlan?.some(node => node['Index Name']?.startsWith('issues_kanban_column_rank_page') &&
        node['Index Cond']?.includes('board_rank')), 'The next page must seek in the column rank index');

      const anchor = page.items[0]!;
      async function move(items: BoardIssue[]) {
        const {result, captured} = await capture(async () => response<BoardMoveResult>(
          await f.request(f.admin, path + '/move', 'POST', {
            version: board.version, issueIds: items.map(item => item.id), beforeId: anchor.id, columnId: column!.id,
            rankWithin: {statusIds: items.map(item => item.statusId)},
          }), 200));
        assert.equal(result.kind, 'moved');
        assert.equal(result.items.length, items.length);
        return captured;
      }

      const single = await move(page.items.slice(1, 2));
      const group = await move(page.items.slice(2));
      assert.ok(group.length <= single.length + 2 && group.length <= 12,
        'Rank does not look up each card individually (' + single.length + ' SQL statements for one card and ' + group.length + ' for the group)');
      const plans = (await explain(group)).flat();
      assert.ok(plans.some(node => node['Index Name'] === 'issues_pkey'));
      assert.ok(plans.some(node => node['Index Name'] === 'issues_board_rank_unique'));
    });
  }
});
