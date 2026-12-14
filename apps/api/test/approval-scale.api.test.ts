// @dataset-cache
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Issue, WorkflowApprovalRound, WorkflowState} from '@taskcup/shared';
import {ApprovalRosterFillWorker} from '../src/modules/workflow/approval-roster-fill';
import {ApprovalReconciliation} from '../src/modules/workflow/approval-reconciliation';
import {SharedWorkflowWorker} from '../src/modules/workflow/shared-worker';
import {ApprovalPublicationWorker} from '../src/modules/workflow/approval-publication';
import {issueFixture, response} from './issues-fixture';
import {approvalPlanDataset, approvalPlanFixture} from './approval-plans-fixture';
import {assertNoLargeSeqScan, captureApprovalPlanQueries, explainPlan, planBuffers, planNodes} from './business-plan-assertions';

const largeTables = ['issues', 'workflow_approval_rounds', 'workflow_approval_people', 'workflow_approval_search'];
type Fixture = Awaited<ReturnType<typeof issueFixture>>;

async function seedGroupRounds(f: Fixture, mode: 'stale' | 'fresh', size: number, share: number) {
  const {project, rareApprover} = await approvalPlanFixture(f, mode);
  const {pool} = f.db;
  const worker = f.app.get(ApprovalReconciliation);
  await worker.onModuleDestroy();
  const setup = await pool.connect();
  const {rows: [group]} = await setup.query<{id: string}>(`INSERT INTO permission_groups(name)
    VALUES('Согласующие от склада') RETURNING id`);
  try {
    await setup.query("SET transaction_timeout='120s'");
    await setup.query("SET statement_timeout='100s'");
    await setup.query(`WITH created AS (
      INSERT INTO users(name,email) SELECT 'Кладовщик № '||n,'demo-group-scale-'||n||'@example.test'
      FROM generate_series(1,$2::int) n RETURNING id
    ) INSERT INTO permission_group_members(group_id,user_id) SELECT $1,id FROM created`, [group!.id,size]);
    if (share) await setup.query(`UPDATE workflow_approval_rounds r SET source_group_ids=ARRAY[$2::uuid],required_approvals=100
      FROM issues i WHERE i.id=r.issue_id AND r.project_id=$1 AND i.number%$3=0`, [project.id,group!.id,share]);
    if (mode === 'fresh') await setup.query('ANALYZE workflow_approval_rounds,permission_group_members,users');
  } finally {
    setup.release(true);
  }
  return {project, rareApprover, worker, group: group!.id};
}

for (const mode of ['stale','fresh'] as const) {
  test(`create, vote and patch 5000 eligible approvers from a 5001-member group beside 200000 issues (${mode})`, {timeout: 600_000}, async t => {
    const f = await issueFixture(t,undefined,approvalPlanDataset);
    const {project,rareApprover,group} = await seedGroupRounds(f,mode,5000,0);
    const {pool} = f.db;
    await pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)',[group,rareApprover.id]);
    await pool.query("UPDATE users SET active=false WHERE email='demo-group-scale-1@example.test'");
    await response(await f.request(f.admin,'/projects/' + project.id + '/permissions/assignments',
      'POST',{kind:'group',roleId:'viewer',subjectId:group}),201);
    const {rows:[status]} = await pool.query<{id:string}>(`UPDATE workflow_schemes SET live=jsonb_set(live::jsonb,
      '{workflows,0,approvals,0}',(live::jsonb#>'{workflows,0,approvals,0}')||$2::jsonb)
      WHERE project_id=$1 RETURNING live::jsonb#>>'{workflows,0,approvals,0,statusId}' AS id`,
    [project.id,JSON.stringify({approverIds:[],source:{kind:'groups',groupIds:[group]},requiredApprovals:2})]);
    const fill = f.app.get(ApprovalRosterFillWorker);
    await fill.onModuleDestroy();
    const created = await captureApprovalPlanQueries(() => f.request(f.admin,'/projects/' + project.id + '/issues',
      'POST',{title:'Переоценка запасов на сезон',statusId:status!.id}));
    const issue = await response<Issue>(created.result,201);
    const path = '/issues/' + issue.key + '/approvals';
    const {items:[round]} = await response<{items:WorkflowApprovalRound[]}>(await f.request(f.admin,path),200);
    assert.ok(round);
    assert.equal(created.queries.filter(({text})=>text.includes('reader_grants AS MATERIALIZED') ||
      text.includes('INSERT INTO workflow_approval_people')).length,0,'the issue write schedules the roster without reading or writing it');
    const filled = await captureApprovalPlanQueries(()=> (fill as unknown as {transferBatch():Promise<boolean>}).transferBatch());
    assert.equal(filled.result,true);
    const complete = await pool.query(`SELECT FROM workflow_approval_people WHERE round_id=$1 AND removed_at IS NULL`,[round.id]);
    assert.equal(complete.rowCount,5000);
    const vote = await captureApprovalPlanQueries(() => f.request(rareApprover,path+'/'+round.id+'/decision','POST',{decision:'approve'}));
    const voted = await response<WorkflowApprovalRound>(vote.result,201);
    const patched = await captureApprovalPlanQueries(() => f.request(f.admin,path+'/'+round.id+'/people','PATCH',
      {version:voted.version,remove:[rareApprover.id]}));
    await response(patched.result,200);
    const {rows:[count]} = await pool.query<{n:number}>(`
      SELECT count(*)::int AS n FROM workflow_approval_people WHERE round_id=$1 AND removed_at IS NULL`,[round.id]);
    assert.equal(count!.n,4999);
    for (const [label,{queries},mutation] of [
      ['background fill',filled,'INSERT INTO workflow_approval_people'],
      ['vote',vote,'UPDATE workflow_approval_people SET decision'],
      ['patch',patched,'FROM changes c WHERE p.round_id'],
    ] as const) {
      const index = queries.findIndex(({text}) => text.includes(mutation));
      assert.ok(index>=0);
      const writer = queries[index]!.client;
      const start = queries.slice(0,index).map(({text,client}) => client===writer && text==='BEGIN').lastIndexOf(true);
      const position = queries.slice(start+1,index).filter(({text,client}) =>
        client===writer && text.includes('reader_grants AS MATERIALIZED'));
      assert.equal(position.length,3,`${label} checks 5000 approvers in bounded permission windows`);
      if (label==='background fill') {
        const issueLock = queries.findIndex(({text,client})=>client===writer && text.includes('FOR NO KEY UPDATE NOWAIT'));
        assert.ok(issueLock>=0 && position.every(statement=>queries.indexOf(statement)<issueLock),
          'background eligibility is checked before locking the issue');
      }
      if (label==='vote') {
        const issueLock = queries.findIndex(({text,client}) =>
          client===writer && /SELECT id FROM issues WHERE id=\$\d+\b[\s\S]* FOR UPDATE$/.test(text));
        assert.ok(issueLock>=0 && position.every(statement => queries.indexOf(statement)<issueLock),
          'group eligibility is checked before locking the issue');
        const decisions = queries.filter(({text,client}) => client===writer &&
          text.includes('SELECT user_id,decision FROM workflow_approval_people'));
        assert.equal(decisions.length,1,'quorum checks all recorded decisions in one query');
        const plan = await explainPlan(pool,queries,decisions[0]!);
        assertNoLargeSeqScan(plan,largeTables);
        assert.ok(planNodes(plan).some(node => node['Index Name']==='workflow_approval_people_pkey'));
      }
      let buffers = 0;
      for (const statement of position) {
        const plan = await explainPlan(pool,queries,statement);
        assertNoLargeSeqScan(plan,largeTables);
        assert.ok(planNodes(plan).some(node => node['Index Name']==='issues_pkey'));
        buffers += planBuffers(plan);
      }
      assert.ok(buffers<160_000,`${label} reads only the current roster`);
      t.diagnostic(label+' roster visibility buffers '+buffers);
    }
    const written = patched.queries.find(({text}) => text.includes('removed AS') && text.includes('FROM changes c WHERE p.round_id'));
    assert.ok(written);
    const write = await explainPlan(pool,patched.queries,written);
    assertNoLargeSeqScan(write,largeTables);
    assert.ok(planNodes(write).some(node => node['Index Name']==='workflow_approval_people_pkey'));
    assert.ok(planBuffers(write)<4_000,'patch reads and writes the affected round only');
  });

  test(`shared scheme transfer seeks indexed portions across 200000 issues with 5000 approvers (${mode})`, {timeout: 600_000}, async t => {
    const f = await issueFixture(t,undefined,approvalPlanDataset);
    const {project,group} = await seedGroupRounds(f,mode,5000,0);
    const worker = f.app.get(SharedWorkflowWorker);
    await worker.onModuleDestroy();
    await f.app.get(ApprovalPublicationWorker).onModuleDestroy();
    const {pool} = f.db;
    await pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
    await response(await f.request(f.admin, '/projects/' + project.id + '/permissions/assignments',
      'POST',{kind:'group',roleId:'viewer',subjectId:group}),201);
    const route = '/projects/' + project.id + '/workflow';
    const {live} = await response<WorkflowState>(await f.request(f.admin,route),200);
    const old = live.workflows[0]!.approvals![0]!.statusId;
    const target = randomUUID();
    const scheme = JSON.parse(JSON.stringify(live).replaceAll(old,target)) as WorkflowState['live'];
    scheme.statuses.find(status => status.id===target)!.name = 'Приёмка на центральном складе';
    Object.assign(scheme.workflows[0]!.approvals![0]!, {approverIds:[],source:{kind:'groups',groupIds:[group]},requiredApprovals:100});
    const {id} = await response<{id:string}>(await f.request(f.admin,'/admin/workflow-schemes','POST',
      {name:'Схема центрального склада',description:'',scheme}),201);
    const {migrationId} = await response<{migrationId:string}>(await f.request(f.admin,route + '/scheme','PUT',
      {schemeId:id,moves:{[old]:target}}),202);
    const run = () => (worker as unknown as {transferBatch():Promise<boolean>}).transferBatch();
    const job = async () => (await pool.query<{cursor:string;processed:number;attempts:number;error_code:string|null}>(
      'SELECT cursor,processed,attempts,error_code FROM shared_workflow_migrations WHERE id=$1',[migrationId])).rows[0]!;
    const batch = await captureApprovalPlanQueries(run, text => text.includes('FOR UPDATE OF i') && text.includes('candidate'));
    assert.equal(batch.result,true);
    const first = await job();
    assert.equal(first.error_code,null);
    assert.equal(first.attempts,0);
    assert.equal(first.processed,1);
    assert.ok(first.cursor);
    const selection = batch.queries.find(({plan}) => plan);
    assert.ok(selection?.plan);
    const scan = selection.plan;
    assertNoLargeSeqScan(scan,largeTables);
    assert.ok(planNodes(scan).some(node => node['Index Name']==='workflow_issue_status_move'));
    assert.ok(planBuffers(scan) < 10_000);
    const placements: unknown[] = JSON.parse(String(selection.values[1]));
    for (const sort of planNodes(scan).filter(node => node['Node Type']==='Sort'))
      assert.ok((sort.Plans?.[0]?.['Actual Rows'] ?? Infinity) <= placements.length * 500, 'sort only indexed transfer windows');
    t.diagnostic('Transfer cursor selection buffers ' + planBuffers(scan));
    for (let portion=0; portion<8 && (await job()).processed===1; portion++) assert.equal(await run(),true);
    const second = await job();
    assert.ok(second.cursor>first.cursor);
    assert.equal(second.processed,2);
    assert.equal(second.attempts,0);
  });

  test(`reconciliation budgets a 5000-person group across 200000 pending rounds (${mode})`, {timeout: 600_000}, async t => {
    const f = await issueFixture(t, undefined, approvalPlanDataset);
    const {project, worker, group} = await seedGroupRounds(f, mode, 5000, 1);
    const {pool} = f.db;
    await pool.query(`UPDATE workflow_schemes SET live=jsonb_set(live::jsonb,'{workflows,0,approvals,0}',
      (live::jsonb#>'{workflows,0,approvals,0}')||$2::jsonb) WHERE project_id=$1`,
    [project.id,JSON.stringify({approverIds: [], source:{kind:'groups',groupIds:[group]}, requiredApprovals:100})]);
    await response(await f.request(f.admin, '/projects/' + project.id + '/permissions/assignments',
      'POST', {kind:'group',roleId:'viewer',subjectId:group}), 201);
    await pool.query(`INSERT INTO workflow_approval_reconciliations(id,moves)
      VALUES($1,jsonb_build_array(jsonb_build_object('projectId',$1::uuid))) ON CONFLICT DO NOTHING`, [project.id]);
    const job = async () => (await pool.query<{
      cursor: string | null; processed: number; attempts: number; error_code: string | null;
    }>('SELECT cursor,processed,attempts,error_code FROM workflow_approval_reconciliations WHERE id=$1', [project.id])).rows[0]!;
    let cursor = '';
    for (let portion = 0; portion < 3; portion++) {
      const rosterRead = (text: string) => text.includes('coalesce(roster.people');
      const readerGrants = (text: string) => text.includes('reader_grants AS MATERIALIZED');
      const batch = await captureApprovalPlanQueries(
        () => (worker as unknown as {transferBatch(): Promise<boolean>}).transferBatch(),
        portion === 0 ? rosterRead : undefined,
      );
      const progress = await job();
      const rollback = batch.queries.findIndex(({text}) => text.startsWith('ROLLBACK TO SAVEPOINT'));
      const failed = rollback < 0 ? undefined : batch.queries.slice(0,rollback).reverse()
        .find(query => query.client===batch.queries[rollback]!.client);
      assert.equal(progress.error_code, null,failed?.text.trim().replace(/\s+/g,' ').slice(0,150));
      assert.equal(progress.attempts, 0);
      assert.equal(progress.processed, portion + 1);
      assert.ok(progress.cursor && progress.cursor > cursor);
      cursor = progress.cursor;
      if (portion !== 0) continue;
      const roster = batch.queries.find(({text}) => rosterRead(text));
      assert.ok(roster);
      const queries = batch.queries.filter(({text,client}) => client===roster.client && (rosterRead(text) || readerGrants(text)));
      assert.equal(queries.filter(({text}) => rosterRead(text)).length,1,'one roster read per portion');
      assert.equal(queries.filter(({text}) => readerGrants(text)).length,5,'five permission windows for 5000 people');
      for (const statement of queries) {
        const plan = statement.plan ?? await explainPlan(pool,batch.queries,statement);
        assert.ok(plan);
        assertNoLargeSeqScan(plan, largeTables);
        assert.ok(planBuffers(plan) < 50_000, 'bounded work for one permission window');
        t.diagnostic('Reconciliation portion buffers ' + planBuffers(plan));
      }
    }
    const {rows: [size]} = await pool.query<{people:number; restricted:boolean}>(`
      SELECT count(p.user_id)::int AS people,i.security_level_id IS NOT NULL AS restricted
      FROM workflow_approval_rounds r JOIN issues i ON i.id=r.issue_id
      LEFT JOIN workflow_approval_people p ON p.round_id=r.id AND p.removed_at IS NULL
      WHERE r.project_id=$1 AND r.issue_id=$2 AND r.state='pending' GROUP BY i.security_level_id`, [project.id,cursor]);
    assert.ok(size);
    assert.equal(size.people,size.restricted ? 0 : 5000);
  });

  test(`account and group changes schedule reconciliation through indexes on 200000 rounds (${mode})`, {timeout: 600_000}, async t => {
    const f = await issueFixture(t, undefined, approvalPlanDataset);
    const {project, rareApprover, worker, group} = await seedGroupRounds(f, mode, 1, 5);
    const {pool} = f.db;
    const {rows: [common]} = await pool.query<{id: string}>("SELECT id FROM users WHERE email='demo-approver-01@example.test'");
    const {rows: [newMember]} = await pool.query<{id: string}>("SELECT id FROM users WHERE email='demo-group-scale-1@example.test'");
    const {rows: [specialistGroup]} = await pool.query<{id:string}>(`
      INSERT INTO permission_groups(name) VALUES('Комиссия по нестандартным грузам') RETURNING id`);
    await pool.query(`UPDATE workflow_approval_rounds SET source_group_ids=array_append(source_group_ids,$2::uuid)
      WHERE id=(SELECT id FROM workflow_approval_rounds WHERE project_id=$1 AND state='pending' ORDER BY issue_id DESC LIMIT 1)`,
    [project.id,specialistGroup!.id]);
    const run = (userId: string | null, groupId: string) => (worker as unknown as {
      scheduleBySource(userId: string | null, groups: string, values: string[]): Promise<void>;
    }).scheduleBySource(userId, 'ARRAY[$2::uuid]', [groupId]);
    for (const [user, groupId, expected] of [[common!.id,group,true],[newMember!.id,group,true],
      [newMember!.id,specialistGroup!.id,true],[rareApprover.id,f.outsider.id,true],
      [f.outsider.id,f.outsider.id,false],[null,specialistGroup!.id,true],[null,f.outsider.id,false]] as const) {
      await pool.query('DELETE FROM workflow_approval_reconciliations WHERE id=$1', [project.id]);
      const batch = await captureApprovalPlanQueries(() => run(user,groupId));
      assert.equal((await pool.query('SELECT id FROM workflow_approval_reconciliations WHERE id=$1',[project.id])).rowCount, Number(expected));
      const statement = batch.queries.find(({text}) => /INSERT INTO workflow_approval_reconciliations AS job/i.test(text));
      assert.ok(statement);
      const plan = await explainPlan(pool, batch.queries, statement);
      t.diagnostic('Schedule buffers ' + planBuffers(plan) + ', expected match ' + expected);
      assertNoLargeSeqScan(plan, largeTables);
      const nodes = planNodes(plan);
      assert.ok(nodes.some(node => node['Index Name']?.startsWith('workflow_approval_')));
      assert.ok(planBuffers(plan) < 10_000, 'scheduling does not read all rounds of a large project');
    }
  });
}
