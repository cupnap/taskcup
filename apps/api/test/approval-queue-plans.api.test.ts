// @dataset-cache
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {changedIssueSecurity, changedPermissionScopes, readPermissionEpoch} from '../src/core/permission-snapshot';
import {ApprovalRosterFillWorker} from '../src/modules/workflow/approval-roster-fill';
import {ApprovalReconciliation} from '../src/modules/workflow/approval-reconciliation';
import {issueFixture, response} from './issues-fixture';
import {approvalPlanDataset, approvalPlanFixture} from './approval-plans-fixture';
import {assertNoLargeSeqScan, captureApprovalPlanQueries, explainPlan, planBuffers, planNodes} from './business-plan-assertions';

const largeTables = ['issues', 'workflow_approval_rounds', 'workflow_approval_people', 'workflow_approval_search', 'permission_scope_changes'];
const selection = (text: string) => /workflow_approval_rounds[\s\S]+FOR (?:NO KEY )?UPDATE OF i/i.test(text);

for (const mode of ['stale','fresh'] as const) {
  test(`approval inbox and permission reconciliation use bounded index plans (${mode})`, {timeout: 600_000}, async t => {
    const f = await issueFixture(t, undefined, approvalPlanDataset);
    const {project, rareApprover, visibleKeys} = await approvalPlanFixture(f, mode);
    const {pool} = f.db;
    const inbox = await captureApprovalPlanQueries(() => f.request(rareApprover, '/projects/' + project.id + '/approvals?view=mine'));
    const {items} = await response<{items: {key: string}[]}>(inbox.result, 200);
    assert.deepEqual(items.map(item => item.key).sort(), [...visibleKeys].sort());
    const inboxQueries = inbox.queries.filter(({text}) => /workflow_approval_(rounds|people)/.test(text));
    assert.ok(inboxQueries.length <= 4, 'one page of rounds and batched participant data');
    const page = inboxQueries.find(({text}) => text.includes('__taskcup_cursor'))!;
    const inboxPlan = await explainPlan(pool, inbox.queries, page);
    assertNoLargeSeqScan(inboxPlan, largeTables);
    const index = planNodes(inboxPlan).find(node => node['Index Name'] === 'workflow_approval_people_user');
    assert.ok(index);
    assert.equal(index['Actual Rows'] * index['Actual Loops'], 34);
    assert.ok(planBuffers(inboxPlan) < 1200, 'inbox reads only the specialist’s rounds');
    for (const node of planNodes(inboxPlan).filter(node => node['Node Type'] === 'Sort'))
      assert.ok((node.Plans?.[0]?.['Actual Rows'] ?? Infinity) <= 34, 'sort only the specialist’s candidates');
    t.diagnostic('Inbox page buffers ' + planBuffers(inboxPlan));

    const reconciler = f.app.get(ApprovalReconciliation);
    await reconciler.onModuleDestroy();
    // Disabling a common approver exercises roster writes, history, and the vote projection.
    await pool.query("UPDATE users SET active=false WHERE email='demo-approver-01@example.test'");
    await pool.query(`INSERT INTO workflow_approval_reconciliations(id,moves)
      VALUES($1,jsonb_build_array(jsonb_build_object('projectId',$1::uuid)))`, [project.id]);
    const runBatch = () => (reconciler as unknown as {transferBatch(): Promise<boolean>}).transferBatch();
    const rosterRead = (text: string) => text.includes('coalesce(roster.people');
    const readerGrants = (text: string) => text.includes('reader_grants AS MATERIALIZED');
    // Background loops of the application share the process while a portion runs.
    const background = () => Promise.all(Array.from({length: 8}, () =>
      pool.query('SELECT count(*) FROM workflow_approval_rounds r JOIN users u ON u.id=r.project_id WHERE false')));
    const batch = await captureApprovalPlanQueries(() => Promise.all([runBatch(), background()]).then(([moved]) => moved),
      text => selection(text) || rosterRead(text) || readerGrants(text));
    assert.equal(batch.result, true);
    const {rows: [progress]} = await pool.query<{processed: number; error_code: string | null}>(
      'SELECT processed,error_code FROM workflow_approval_reconciliations WHERE id=$1', [project.id]);
    assert.deepEqual(progress, {processed:16,error_code:null});
    const {rows: [history]} = await pool.query<{count: number}>(
      "SELECT count(*)::int AS count FROM issue_history WHERE field='approvalPeople' AND actor_id IS NULL");
    assert.equal(history?.count, 16);

    await t.test('constant query count for changed rosters', inner => {
      // Count only the portion's own transaction, not concurrent application loops.
      const portion = batch.queries.find(({text}) => selection(text))?.client;
      assert.ok(portion, 'find the portion transaction');
      const domainQueries = batch.queries.filter(({text, client}) => client === portion &&
        /\b(workflow_approval_rounds|workflow_approval_people|workflow_approval_search|issue_history|users|workflow_schemes)\b/.test(text) &&
        !/^\s*(ANALYZE|SELECT c\.oid)/.test(text));
      assert.ok(domainQueries.length <= 12, `one fixed set of domain queries for 16 changed rounds, got ${domainQueries.length}`);
      inner.diagnostic('Reconciliation domain queries ' + domainQueries.length);
    });
    await t.test('indexed batch scan', inner => {
      const scan = batch.queries.find(({text}) => selection(text))?.plan;
      assert.ok(scan, 'inspect the actual locking selection before statistics are refreshed');
      assertNoLargeSeqScan(scan, largeTables);
      const nodes = planNodes(scan);
      assert.ok(nodes.some(node => node['Index Name'] === 'workflow_approval_pending_by_issue'));
      assert.ok(nodes.some(node => node['Relation Name'] === 'issues' && node['Index Name'] &&
        node['Index Cond']?.includes('s.issue_id')), 'issue rows must be looked up by the selected round IDs');
      for (const node of nodes.filter(node => node['Node Type'] === 'Sort'))
        assert.ok((node.Plans?.[0]?.['Actual Rows'] ?? Infinity) <= 16, 'order only the locked batch');
      assert.ok(planBuffers(scan) < 500, 'reconciliation reads one batch of issues');
      inner.diagnostic('Reconciliation selection buffers ' + planBuffers(scan));
      for (const [label, matches, bufferBudget] of [
        ['roster', rosterRead, 500],
        // Each distinct approver needs project rules and directory principal lookups.
        ['reader grants', readerGrants, 16 * 5 * 30],
      ] as const) {
        const plan = batch.queries.find(({text}) => matches(text))?.plan;
        assert.ok(plan, 'inspect the actual batch read for ' + label);
        assertNoLargeSeqScan(plan, largeTables);
        assert.ok(planBuffers(plan) < bufferBudget, 'bounded batch buffers for ' + label);
        inner.diagnostic(label + ' buffers ' + planBuffers(plan));
      }
    });
    await t.test('deferred roster uses primary-key lookups', async () => {
      const fill = f.app.get(ApprovalRosterFillWorker);
      await fill.onModuleDestroy();
      const {rows:[target]} = await pool.query<{id:string}>(`
        SELECT r.id FROM issues i JOIN workflow_approval_rounds r ON r.issue_id=i.id
        WHERE i.project_id=$1 AND i.number=$2`,[project.id,Number(visibleKeys[0]!.split('-').at(-1))]);
      await pool.query('UPDATE workflow_approval_rounds SET roster_refresh_pending=true WHERE id=$1',[target!.id]);
      await pool.query(`INSERT INTO workflow_approval_roster_fills (id,project_id,actor_id,moves)
        VALUES($1,$2,$3,jsonb_build_array(jsonb_build_object('projectId',$2::uuid,'refresh',true)))`,
      [target!.id,project.id,f.admin.id]);
      const load = (text: string) => text.includes('i.xmin::text AS version') && text.includes('r.id=$1');
      const dependencies = (text: string) => text.includes('AS "directGroups"');
      const work = await captureApprovalPlanQueries(
        ()=> (fill as unknown as {transferBatch():Promise<boolean>}).transferBatch(),text => load(text) || dependencies(text));
      assert.equal(work.result,true);
      const query = work.queries.find(({text})=>load(text));
      assert.ok(query?.plan);
      assertNoLargeSeqScan(query.plan,largeTables);
      const nodes = planNodes(query.plan);
      assert.ok(nodes.some(node=>node['Index Name']==='workflow_approval_rounds_pkey'));
      assert.ok(nodes.some(node=>node['Index Name']==='issues_pkey'));
      assert.ok(nodes.every(node=>node['Node Type']!=='Sort'));
      assert.ok(work.queries.filter(({client,text})=>client===query.client &&
        /workflow_approval_(rounds|people|search)/.test(text)).length<=8);
      const inputs = work.queries.filter(({client,text}) => client === query.client && dependencies(text));
      assert.equal(inputs.length, 1, 'one batched dependency read before the commit fence');
      assert.ok(inputs[0]?.plan);
      assertNoLargeSeqScan(inputs[0].plan, largeTables);
      assert.ok(planNodes(inputs[0].plan).some(node=>node['Index Name']==='issues_pkey'));
    });

    await t.test('commit fence reads only recently changed permission scopes', async () => {
      const epoch = await readPermissionEpoch(pool);
      await pool.query('UPDATE users SET active=false WHERE id=$1', [f.viewer.id]);
      const work = await captureApprovalPlanQueries(() => pool.query(changedPermissionScopes, [epoch]),
        text => text === changedPermissionScopes);
      assert.equal(work.result.rowCount, 1);
      const plan = work.queries[0]?.plan;
      assert.ok(plan);
      assertNoLargeSeqScan(plan, largeTables);
      assert.ok(planNodes(plan).some(node => node['Index Name'] === 'permission_scope_changes_epoch'));
      assert.ok(planNodes(plan).every(node => node['Node Type'] !== 'Sort'));
    });

    await t.test('commit fence checks only watched issue security versions', async () => {
      const {rows:[current]} = await pool.query<{snapshot:string;ids:string[]}>(`
        SELECT pg_current_snapshot()::text AS snapshot, ARRAY(
          SELECT id FROM issues WHERE project_id=$1 AND number=ANY($2::int[])
        ) AS ids`,[project.id,visibleKeys.map(key => Number(key.split('-').at(-1)))]);
      assert.equal(current!.ids.length,visibleKeys.length);
      const work = await captureApprovalPlanQueries(() => pool.query(changedIssueSecurity, [current!.ids,current!.snapshot]),
        text => text === changedIssueSecurity);
      assert.equal(work.result.rowCount,0);
      const plan = work.queries[0]?.plan;
      assert.ok(plan);
      assertNoLargeSeqScan(plan,largeTables);
      const index = planNodes(plan).find(node => node['Index Name'] === 'issues_pkey');
      assert.equal(index?.['Actual Loops'],current!.ids.length);
      assert.ok(planNodes(plan).every(node => node['Node Type'] !== 'Sort'));
    });
  });
}
