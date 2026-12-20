import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {Issue, IssueConfigProject, IssueOptions, WorkflowApprovalRound, WorkflowApprovalStep, WorkflowState} from '@taskcup/shared';
import {tokenHash} from '../src/core';
import {DiagnosticTelemetry} from '../src/core/diagnostics/telemetry';
import {IssueConfigMigrationWorker} from '../src/modules/issue-config/migration-worker';
import {ApprovalPublicationWorker} from '../src/modules/workflow/approval-publication';
import {ApprovalReconciliation} from '../src/modules/workflow/approval-reconciliation';
import {ApprovalRosterFillWorker} from '../src/modules/workflow/approval-roster-fill';
import {SharedWorkflowWorker} from '../src/modules/workflow/shared-worker';
import {subscribe, webhookReceiver, withWebhookEnv} from './fixtures/webhooks';
import {issueFixture, response, type IssueTestUser} from './issues-fixture';
import {captureApprovalPlanQueries} from './business-plan-assertions';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
type Worker = {onModuleDestroy(): Promise<void>};

async function configure(f: Fixture, step: Partial<WorkflowApprovalStep> = {}) {
  const route = '/projects/' + f.main.id + '/workflow';
  const {statuses} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const review = statuses.find(status => status.category === 'in_progress')!;
  const done = statuses.find(status => status.category === 'done')!;
  const returned = statuses.find(status => status.category === 'todo')!;
  const {live, version} = await response<WorkflowState>(await f.request(f.admin, route), 200);
  live.workflows[0]!.approvals = [{statusId: review.id, name: 'Согласование поставки', approverIds: [f.member.id, f.viewer.id],
    approvedStatusId: done.id, declinedStatusId: returned.id, ...step}];
  const saved = await response<WorkflowState>(await f.request(f.admin, route + '/draft', 'PUT', {version, scheme: live}), 200);
  await response(await f.request(f.admin, route + '/publish', 'POST', {version: saved.version}), 200);
  return {review, done, route};
}

async function republish(f: Fixture, route: string, step: Partial<WorkflowApprovalStep>) {
  const {live, version} = await response<WorkflowState>(await f.request(f.admin, route), 200);
  live.workflows[0]!.approvals = [{...live.workflows[0]!.approvals![0]!, ...step}];
  const saved = await response<WorkflowState>(await f.request(f.admin, route + '/draft', 'PUT', {version, scheme: live}), 200);
  return response<WorkflowState>(await f.request(f.admin, route + '/publish', 'POST', {version: saved.version}), 200);
}

async function addGroup(f: Fixture, name: string, people: string[]) {
  const {rows: [group]} = await f.db.pool.query<{id: string}>('INSERT INTO permission_groups(name) VALUES($1) RETURNING id', [name]);
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) SELECT $1,id FROM unnest($2::uuid[]) id', [group!.id, people]);
  return group!.id;
}

async function crowdGroup(f: Fixture, size: number, extra: string[] = []) {
  const {rows: crowd} = await f.db.pool.query<{id: string}>(`INSERT INTO users(name,email)
    SELECT 'Кладовщик смены '||n,'warehouse-'||n||'-'||gen_random_uuid()||'@example.test' FROM generate_series(1,$1::int) n RETURNING id`, [size]);
  await f.db.pool.query(`INSERT INTO project_members(project_id,user_id,role) SELECT $1,id,'viewer' FROM unnest($2::uuid[]) id`,
    [f.main.id, crowd.map(row => row.id)]);
  return addGroup(f, 'Все сотрудники склада', [f.member.id, f.viewer.id, ...extra, ...crowd.map(row => row.id)]);
}

// Pending rounds as the previous approval configuration left them, without per-item API calls.
async function seedPendingRounds(f: Fixture, review: string, count: number) {
  const sample = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Принять партию упаковки', statusId: review}), 201);
  await f.db.pool.query(`INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
    SELECT s.project_id,1000+n,s.type_id,s.status_id,s.priority_id,'Принять партию упаковки № '||n,s.author_id
    FROM issues s CROSS JOIN generate_series(1,$2::int) n WHERE s.id=$1`, [sample.id, count - 1]);
  await f.db.pool.query(`INSERT INTO workflow_approval_rounds(project_id,issue_id,workflow_id,status_id,approved_status_id,
      declined_status_id,name,configuration_version)
    SELECT i.project_id,i.id,m.workflow_id,m.status_id,m.approved_status_id,m.declined_status_id,m.name,m.configuration_version
    FROM issues i CROSS JOIN workflow_approval_rounds m WHERE m.issue_id=$1 AND i.project_id=m.project_id AND i.number>1000`, [sample.id]);
  await f.db.pool.query(`INSERT INTO workflow_approval_people(round_id,user_id)
    SELECT r.id,u FROM workflow_approval_rounds r CROSS JOIN unnest(ARRAY[$2::uuid,$3::uuid]) u WHERE r.project_id=$1 AND r.issue_id<>$4`,
  [f.main.id, f.member.id, f.viewer.id, sample.id]);
  await f.db.pool.query(`INSERT INTO workflow_approval_search(project_id,issue_id,round_id,state,approver_ids)
    SELECT r.project_id,r.issue_id,r.id,'pending',ARRAY[$2::uuid,$3::uuid] FROM workflow_approval_rounds r
    WHERE r.project_id=$1 AND r.issue_id<>$4`, [f.main.id, f.member.id, f.viewer.id, sample.id]);
  await f.db.pool.query('ANALYZE');
  return sample;
}

async function freshRosters(f: Fixture, version: number) {
  const {rows} = await f.db.pool.query<{people: number; search: number; rounds: number}>(`
    SELECT people,search,count(*)::int AS rounds FROM (
      SELECT (SELECT count(*)::int FROM workflow_approval_people p WHERE p.round_id=r.id AND p.removed_at IS NULL) AS people,
        (SELECT cardinality(s.approver_ids) FROM workflow_approval_search s WHERE s.round_id=r.id AND s.state='pending') AS search
      FROM workflow_approval_rounds r WHERE r.project_id=$1 AND r.state='pending' AND r.configuration_version>=$2
    ) counts GROUP BY people,search ORDER BY people,search`, [f.main.id, version]);
  return rows;
}

const pendingRound = async (f: Fixture, key: string, actor = f.admin) =>
  (await response<{items: WorkflowApprovalRound[]}>(await f.request(actor, '/issues/' + key + '/approvals'), 200))
    .items.find(round => round.state === 'pending')!;
const approve = (f: Fixture, actor: IssueTestUser, key: string, id: string) =>
  f.request(actor, '/issues/' + key + '/approvals/' + id + '/decision', 'POST', {decision: 'approve'});
const publishedEvents = async (f: Fixture, version: number) => (await f.db.pool.query(`SELECT 1 FROM outbox_events
  WHERE type='workflow.published' AND payload->>'projectId'=$1 AND (payload->>'version')::int=$2`, [f.main.id, version])).rowCount;
// Deactivation ends the person's sessions; a returning person signs in again.
async function signIn(f: Fixture, person: IssueTestUser): Promise<IssueTestUser> {
  const token = randomBytes(32).toString('hex');
  await f.db.pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 day')", [person.id, tokenHash(token)]);
  return {id: person.id, cookie: 'taskcup_session=' + token};
}
const runBatch = (worker: object) => (worker as {transferBatch(): Promise<boolean>}).transferBatch();

test('continuing a partial roster honors a concurrent manual edit', async t => {
  const f = await issueFixture(t);
  const {review, route} = await configure(f);
  const issue = await seedPendingRounds(f, review.id, 1);
  const group = await crowdGroup(f, 111, [f.admin.id]);
  const publisher = f.app.get(ApprovalPublicationWorker);
  await publisher.onModuleDestroy();
  await republish(f, route, {approverIds: [], source: {kind: 'groups', groupIds: [group]}, requiredApprovals: 2});
  const {pool} = f.db;
  await pool.query('UPDATE workflow_approval_publications SET roster_budget=50,roster_ceiling=50 WHERE id=$1', [f.main.id]);
  const advance = () => waitFor(() => runBatch(publisher), 20_000, 25);
  assert.equal(await advance(), true);
  const round = await pendingRound(f, issue.key);
  const {rows: [partial]} = await pool.query<{roster_after: string}>(
    'SELECT roster_after FROM workflow_approval_publications WHERE id=$1 AND roster_round=$2', [f.main.id, round.id]);
  assert.ok(partial?.roster_after);
  const {rows: [later]} = await pool.query<{id: string}>(`SELECT id FROM users
    WHERE email LIKE 'warehouse-%' AND id>$1 ORDER BY id LIMIT 1`, [partial.roster_after]);
  const excluded = await signIn(f, {...later!, cookie: ''});
  const url = '/issues/' + issue.key + '/approvals/' + round.id;
  const kept = [f.member.id, f.admin.id];
  await response(await f.request(f.admin, url + '/people', 'PUT', {approverIds: kept, version: round.version}), 200);
  const job = async () => (await pool.query<{state: string; attempts: number}>(
    'SELECT state,attempts FROM workflow_approval_publications WHERE id=$1', [f.main.id])).rows[0];
  for (let portion = 0; portion < 6 && (await job())?.state !== 'completed'; portion++)
    assert.equal(await advance(), true);
  assert.deepEqual(await job(), {state: 'completed', attempts: 0});
  const {rows: stored} = await pool.query<{id: string}>(`SELECT user_id AS id FROM workflow_approval_people
    WHERE round_id=$1 AND removed_at IS NULL ORDER BY user_id`, [round.id]);
  assert.deepEqual(stored.map(person => person.id), kept.sort());
  for (const [actor, keys] of [[excluded, []], [f.member, [issue.key]]] as const) {
    for (const path of ['/projects/' + f.main.id + '/approvals?view=mine',
      '/query/search?' + new URLSearchParams({q: 'approver = currentUser() AND approvalStatus = pending'})]) {
      const {items} = await response<{items: {key: string}[]}>(await f.request(actor, path), 200);
      assert.deepEqual(items.map(item => item.key), keys);
    }
  }
  assert.equal((await approve(f, excluded, issue.key, round.id)).status, 403);
  await response(await approve(f, f.member, issue.key, round.id), 201);
  assert.equal((await pool.query(`SELECT 1 FROM mail_delivery WHERE user_id=$1 AND notice_reference=$2`,
    [excluded.id,round.id])).rowCount,0);
});

test('a live 5000-person approval round has bounded participant pages and a previous fill resumes', {timeout: 180_000}, async t => {
  const f = await issueFixture(t);
  const {review, route} = await configure(f);
  const issue = await seedPendingRounds(f, review.id, 1);
  const group = await crowdGroup(f, 4_998);
  const publisher = f.app.get(ApprovalPublicationWorker);
  await publisher.onModuleDestroy();
  await republish(f, route, {approverIds: [], source: {kind: 'groups', groupIds: [group]}, requiredApprovals: 2});
  // The card must reflect the live group even when only the first portion of its roster has committed.
  await f.db.pool.query('UPDATE workflow_approval_publications SET roster_budget=100,roster_ceiling=100 WHERE id=$1', [f.main.id]);
  assert.equal(await waitFor(() => runBatch(publisher), 20_000, 25), true);
  const path = '/issues/' + issue.key + '/approvals';
  type PagedRound = WorkflowApprovalRound & {approvalsCursor: string | null};
  const {items: [round]} = await response<{items: PagedRound[]}>(await f.request(f.viewer, path), 200);
  assert.equal(round?.state, 'pending');
  assert.equal(round.canVote, true);
  assert.equal(round.needsApprovers, false);
  assert.equal(round.approvals.length, 100);
  assert.ok(round.approvalsCursor);
  const participants = path + '/' + round.id + '/participants';
  const next = participants + '?' + new URLSearchParams({cursor: round.approvalsCursor, limit: '50'});
  const page = await response<{items: PagedRound['approvals']; nextCursor: string}>(await f.request(f.viewer, next), 200);
  assert.ok(page.nextCursor);
  assert.equal(new Set([...round.approvals, ...page.items].map(person => person.id)).size, 150);
  const cursor = await f.request(f.viewer, participants + '?cursor=broken');
  assert.equal(cursor.status, 400);
  const hidden = await response(await f.request(f.outsider, next), 404);
  assert.deepEqual(hidden, await response(await f.request(f.outsider,
    '/issues/SHIP-999999/approvals/' + round.id + '/participants'), 404));
  const fill = f.app.get(ApprovalRosterFillWorker);
  await fill.onModuleDestroy();
  const created = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title:'Приёмка новой партии крупной группой',statusId:review.id,
  }),201);
  const fresh = await pendingRound(f,created.key,f.viewer);
  assert.equal(fresh.approvals.length,100);
  assert.equal(fresh.canVote,true);
  const storedCount = async () => (await f.db.pool.query<{count:number}>(`
    SELECT count(*)::int AS count FROM workflow_approval_people WHERE round_id=$1 AND removed_at IS NULL`,
  [fresh.id])).rows[0]!.count;
  assert.equal(await storedCount(),0,'the initial issue write only schedules the roster');
  assert.equal(await waitFor(async () => {
    await runBatch(fill);
    return !(await f.db.pool.query('SELECT FROM workflow_approval_roster_fills WHERE id=$1',[fresh.id])).rowCount;
  },60_000),true);
  const project = await response<{items: PagedRound[]}>(await f.request(f.viewer,
    '/projects/' + f.main.id + '/approvals?view=pending'),200);
  const preview = project.items.find(item => item.id===fresh.id)!;
  assert.ok(preview?.approvalsCursor);
  const storedPath = '/issues/' + created.key + '/approvals/' + fresh.id + '/participants?';
  const stored = await response<{items: PagedRound['approvals']}>(await f.request(f.viewer,
    storedPath + new URLSearchParams({view:'stored',cursor:preview.approvalsCursor})),200);
  assert.equal(new Set([...preview.approvals,...stored.items].map(person => person.id)).size,150);
  assert.equal((await f.request(f.viewer,'/issues/' + created.key + '/approvals/invalid/participants')).status,400);
  assert.equal(await storedCount(),5_000);
  // This is the state an earlier runtime left after writing its first 2,000
  // recipients. Exercise resuming a partial roster from that runtime.
  await f.db.pool.query(`
    WITH first AS MATERIALIZED (
      SELECT array_agg(user_id ORDER BY user_id) AS people FROM (
        SELECT user_id FROM workflow_approval_people WHERE round_id=$1 ORDER BY user_id LIMIT 2000
      ) page
    ), trimmed AS (
      DELETE FROM workflow_approval_people p USING first WHERE round_id=$1 AND p.user_id<>ALL(first.people)
    ), projected AS (
      UPDATE workflow_approval_search s SET approver_ids=first.people FROM first WHERE round_id=$1
    ), legacy AS (
      UPDATE workflow_approval_rounds SET roster_building=NULL,initial_roster_xid=NULL WHERE id=$1
    )
    INSERT INTO workflow_approval_roster_fills(id,project_id,actor_id,moves,cursor)
    SELECT $1,$2,$3,jsonb_build_array(jsonb_build_object('projectId',$2::uuid)),first.people[2000] FROM first`,
  [fresh.id,f.main.id,f.admin.id]);
  assert.equal(await storedCount(),2_000);
  const {rows:[later]} = await f.db.pool.query<{id:string}>(`SELECT id FROM users WHERE email LIKE 'warehouse-%'
    AND id>(SELECT cursor FROM workflow_approval_roster_fills WHERE id=$1) ORDER BY id LIMIT 1`,[fresh.id]);
  const voter = await signIn(f,{id:later!.id,cookie:''});
  const voted = await response<WorkflowApprovalRound>(await approve(f,voter,created.key,fresh.id),201);
  assert.equal(voted.state,'pending');
  assert.equal(await storedCount(),2_000);
  assert.equal(await waitFor(async () => {
    await runBatch(fill);
    const {rows:[job]} = await f.db.pool.query<{attempts:number}>(
      'SELECT attempts FROM workflow_approval_roster_fills WHERE id=$1',[fresh.id]);
    assert.ok(!job || job.attempts===0);
    return !job;
  },60_000),true);
  assert.equal(await storedCount(),5_000);
  const {rows:[restored]} = await f.db.pool.query(`SELECT p.decision,p.removed_at,$2=ANY(s.approver_ids) AS projected
    FROM workflow_approval_people p JOIN workflow_approval_search s USING(round_id)
    WHERE p.round_id=$1 AND p.user_id=$2`,[fresh.id,voter.id]);
  assert.deepEqual(restored,{decision:'approve',removed_at:null,projected:true});
  // The unmaterialized group can lose visibility before the reconciliation
  // reaches this round. Only eligible candidates count towards the page.
  await f.db.pool.query(`DELETE FROM project_members m
    WHERE m.project_id=$1 AND m.user_id IN (SELECT id FROM users WHERE email LIKE 'warehouse-%')`, [f.main.id]);
  const restricted = await pendingRound(f,issue.key,f.viewer);
  assert.equal(restricted.approvals.length,2);
  assert.equal(restricted.canVote,true);
  assert.equal(restricted.approvalsCursor,null);
});

test('shared scheme transfer budgets roster writes and resumes its issue cursor with 5000 approvers', {timeout: 180_000}, async t => {
  const f = await issueFixture(t);
  const {review, route} = await configure(f);
  const issue = await seedPendingRounds(f, review.id, 9);
  const group = await crowdGroup(f, 4_998);
  const {pool} = f.db;
  await pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const worker = f.app.get(SharedWorkflowWorker);
  await worker.onModuleDestroy();
  const {live} = await response<WorkflowState>(await f.request(f.admin, route), 200);
  const target = randomUUID();
  const scheme = JSON.parse(JSON.stringify(live).replaceAll(review.id, target)) as WorkflowState['live'];
  const statusName = 'Приёмка на центральном складе';
  scheme.statuses.find(status => status.id === target)!.name = statusName;
  Object.assign(scheme.workflows[0]!.approvals![0]!, {approverIds: [], source: {kind: 'groups', groupIds: [group]}, requiredApprovals: 1});
  const shared = await response<{id: string}>(await f.request(f.admin, '/admin/workflow-schemes', 'POST',
    {name: 'Согласование приёмки на складе', description: '', scheme}), 201);
  const {migrationId} = await response<{migrationId: string}>(await f.request(f.admin, route + '/scheme', 'PUT',
    {schemeId: shared.id, moves: {[review.id]: target}}), 202);
  const job = async () => (await pool.query<{state: string; cursor: string | null; processed: number; attempts: number; error_code: string | null}>(
    'SELECT state,cursor,processed,attempts,error_code FROM shared_workflow_migrations WHERE id=$1', [migrationId])).rows[0]!;
  assert.equal(await runBatch(worker), true);
  const first = await job();
  assert.equal(first.error_code, null);
  assert.equal(first.attempts, 0);
  assert.equal(first.processed, 1, 'a 5000-person roster consumes a portion');
  assert.ok(first.cursor);
  await pool.query(`UPDATE shared_workflow_migrations
    SET state='failed',attempts=8,roster_budget=50,roster_ceiling=50 WHERE id=$1`,[migrationId]);
  await response(await f.request(f.admin,'/admin/workflow-schemes/migrations/'+migrationId+'/retry','POST',{}),200);
  const {rows:[retried]} = await pool.query(`SELECT cursor,processed,attempts,roster_budget,roster_ceiling
    FROM shared_workflow_migrations WHERE id=$1`,[migrationId]);
  assert.deepEqual(retried,{cursor:first.cursor,processed:1,attempts:0,roster_budget:2000,roster_ceiling:5000});
  assert.equal(await waitFor(async () => {
    await runBatch(worker);
    return (await job()).state === 'completed';
  }, 90_000), true);
  const projection = await response<WorkflowState>(await f.request(f.admin, route), 200);
  const statusId = projection.live.statuses.find(status => status.name === statusName)!.id;
  const {rows: [rosters]} = await pool.query(`SELECT count(*)::int AS rounds,min(people)::int AS min,max(people)::int AS max
    FROM (SELECT count(p.user_id) AS people FROM workflow_approval_rounds r
      JOIN workflow_approval_people p ON p.round_id=r.id AND p.removed_at IS NULL
      WHERE r.project_id=$1 AND r.state='pending' AND r.status_id=$2 GROUP BY r.id) sizes`, [f.main.id,statusId]);
  assert.deepEqual(rosters, {rounds: 9, min: 5000, max: 5000});
  const {rows:[events]} = await pool.query(`SELECT
    (SELECT count(*)::int FROM outbox_events WHERE type='workflow.shared.changed'
      AND payload->>'schemeId'=$1 AND payload->>'operation'='attached') AS transfer,
    (SELECT count(*)::int FROM outbox_events e JOIN workflow_approval_rounds r ON r.id::text=e.payload->>'approvalId'
      WHERE e.type='workflow.approval.required' AND r.project_id=$2 AND r.status_id=$3) AS requests`,[shared.id,f.main.id,statusId]);
  assert.deepEqual(events,{transfer:1,requests:0});
  const round = await pendingRound(f, issue.key, f.member);
  await response(await approve(f, f.member, issue.key, round.id), 201);
});

async function waitFor(check: () => Promise<boolean>, ms: number, step = 250) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await delay(step);
  }
  return false;
}

test('publication with a 1500-person approver group over 321 work items finishes and accepts a vote', {timeout: 600_000}, async t => {
  const f = await issueFixture(t);
  const {review, route} = await configure(f);
  const sample = await seedPendingRounds(f, review.id, 321);
  const groupId = await crowdGroup(f, 1500);
  const published = await republish(f, route, {approverIds: [], source: {kind: 'groups', groupIds: [groupId]}, requiredApprovals: 1});
  const job = () => f.db.pool.query<{state: string; attempts: number; processed: number}>(
    'SELECT state,attempts,processed FROM workflow_approval_publications WHERE id=$1', [f.main.id]).then(({rows}) => rows[0]);
  const finished = await waitFor(async () => (await job())?.state === 'completed', 240_000, 1000);
  assert.ok(finished, 'publication did not finish: ' + JSON.stringify(await job()));
  assert.deepEqual(await freshRosters(f, published.version), [{people: 1502, search: 1502, rounds: 321}]);
  assert.equal(await publishedEvents(f, published.version), 1);
  const round = await pendingRound(f, sample.key, f.member);
  assert.equal(round.canVote, true);
  assert.equal((await response<WorkflowApprovalRound>(await approve(f, f.member, sample.key, round.id), 201)).state, 'approved');
});

test('republishing 3000 rounds emits one workflow event and leaves neighbouring notifications on the normal stream', {timeout: 150_000}, async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  const {review, route} = await configure(f);
  await seedPendingRounds(f,review.id,3000);
  const next = await f.project('NEXT');
  const {pool} = f.db;
  await pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[next.id,f.member.id]);
  await pool.query('INSERT INTO mail_verified_addresses(user_id,email,verified_at) SELECT id,email,now() FROM users WHERE id=ANY($1::uuid[])',
    [[f.member.id,f.viewer.id]]);
  const adjacent = await response<Issue>(await f.request(f.admin,`/projects/${next.id}/issues`,'POST',{title:'Соседняя заявка'}),201);
  const {requests,url} = await webhookReceiver(t, ({reply}) => { reply.writeHead(204).end(); });
  const required = 'workflow.approval.required';
  await subscribe(f,url,{events:[required,'workflow.published']});
  const {rows:[rule]} = await pool.query<{id:string}>(`INSERT INTO automation_rules(name,actor_id,owner_id,project_id,project_ids,enabled,notify_on_error,trigger,steps)
    VALUES('Проверка запроса согласования',$1,$1,$2,ARRAY[$2]::uuid[],true,false,$3,$4) RETURNING id`,[f.admin.id,f.main.id,
    JSON.stringify({kind:'events',events:[required]}),JSON.stringify([{kind:'comment',body:'Нужно согласование.'}])]);
  const {rows:[start]} = await pool.query<{position:string}>('SELECT max(position) AS position FROM outbox_events');
  const published = await republish(f,route,{name:'Уточнённая приёмка упаковки'});
  assert.ok(await waitFor(async () => await publishedEvents(f,published.version)===1,90_000));
  const {rows:events} = await pool.query(`SELECT type,count(*)::int AS events FROM outbox_events
    WHERE position>$1 AND payload->>'projectId'=$2 AND type IN ('workflow.published',$3) GROUP BY type ORDER BY type`,
  [start!.position,f.main.id,required]);
  assert.deepEqual(events,[{type:'workflow.published',events:1}]);
  await response(await f.request(f.admin,'/issues/'+adjacent.key,'PATCH',{assigneeId:f.member.id}),200);
  assert.ok(await waitFor(async () => !!(await pool.query(`SELECT FROM notifications n
    JOIN notification_changes c ON c.notification_id=n.id WHERE n.issue_id=$1 AND n.user_id=$2
    AND c.event_position>$3 AND c.changes @> '[{"kind":"assigned"}]'`,
  [adjacent.id,f.member.id,start!.position])).rowCount,20_000));
  assert.ok(await waitFor(async () => requests.some(({body}) => body.event==='workflow.published'),20_000));
  assert.deepEqual(requests.map(({body}) => body.event),['workflow.published']);
  assert.equal((await pool.query('SELECT FROM automation_runs WHERE rule_id=$1',[rule!.id])).rowCount,0);
  assert.equal((await pool.query(`SELECT FROM notifications n JOIN notification_changes c ON c.notification_id=n.id
    JOIN workflow_approval_rounds r ON r.issue_id=n.issue_id WHERE r.project_id=$1 AND r.configuration_version=$2
    AND c.event_position>$3 AND c.changes @> '[{"fields":["approvalRequested"]}]'`,[f.main.id,published.version,start!.position])).rowCount,0);
  assert.equal((await pool.query(`SELECT FROM mail_delivery d JOIN workflow_approval_rounds r ON r.id::text=d.notice_reference
    WHERE r.project_id=$1 AND r.configuration_version=$2 AND d.notice_template=$3`,[f.main.id,published.version,required])).rowCount,6000);
});

test('a portion that times out shrinks its roster budget and resumes inside one large roster', {timeout: 600_000}, async t => {
  const f = await issueFixture(t);
  const {review, route} = await configure(f);
  const sample = await seedPendingRounds(f, review.id, 3);
  const groupId = await crowdGroup(f, 1500);
  // Any roster write above 400 people exceeds the 2.5 s statement limit of a portion.
  await f.db.pool.query(`CREATE FUNCTION test_slow_roster_write() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF (SELECT count(*) FROM written) > 400 THEN PERFORM pg_sleep(3); END IF; RETURN NULL; END $$`);
  await f.db.pool.query(`CREATE TRIGGER test_slow_roster_write AFTER INSERT ON workflow_approval_people
    REFERENCING NEW TABLE AS written FOR EACH STATEMENT EXECUTE FUNCTION test_slow_roster_write()`);
  const publisher = f.app.get(ApprovalPublicationWorker);
  await publisher.onModuleDestroy();
  const published = await republish(f, route, {approverIds: [], source: {kind: 'groups', groupIds: [groupId]}, requiredApprovals: 1});
  const job = () => f.db.pool.query<{state: string; attempts: number}>(
    'SELECT state,attempts FROM workflow_approval_publications WHERE id=$1', [f.main.id]).then(({rows}) => rows[0]!);
  let portions = 0;
  while ((await job()).state !== 'completed' && portions++ < 100) {
    await f.db.pool.query('UPDATE workflow_approval_publications SET ready_at=now() WHERE id=$1', [f.main.id]);
    assert.equal(await waitFor(() => runBatch(publisher), 20_000, 25), true);
  }
  assert.equal((await job()).state, 'completed', 'the publication must finish after ' + portions + ' portions');
  await f.db.pool.query('DROP TRIGGER test_slow_roster_write ON workflow_approval_people');
  assert.deepEqual(await freshRosters(f, published.version), [{people: 1502, search: 1502, rounds: 3}]);
  const {rows: [history]} = await f.db.pool.query<{count: number}>(`SELECT count(*)::int AS count FROM issue_history
    WHERE issue_id=$1 AND field='approvalStatus' AND new_value='"pending"'::jsonb`, [sample.id]);
  assert.equal(history!.count, 2, 'one pending entry for the original round and one for the rebuilt round');
  assert.equal(await publishedEvents(f, published.version), 1);
  const round = await pendingRound(f, sample.key, f.viewer);
  assert.equal((await response<WorkflowApprovalRound>(await approve(f, f.viewer, sample.key, round.id), 201)).state, 'approved');
});

test('reconciliation keeps retrying an automatic outcome during a work type migration and completes after it', {timeout: 300_000}, async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const {review, done} = await configure(f);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Согласовать списание тары', statusId: review.id}), 201);
  const round = await pendingRound(f, issue.key);
  assert.equal((await response<WorkflowApprovalRound>(await approve(f, f.member, issue.key, round.id), 201)).state, 'pending');

  const migrations = f.app.get(IssueConfigMigrationWorker);
  const reconciler = f.app.get(ApprovalReconciliation);
  await Promise.all([migrations, reconciler].map(worker => (worker as Worker).onModuleDestroy()));
  const options = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const type = options.types.find(item => item.isDefault)!;
  const {id: replacement} = await response<{id: string}>(await f.request(f.admin, '/admin/issue-config/types', 'POST',
    {name: 'Списание тары', level: 'standard'}), 201);
  const {id: scheme} = await response<{id: string}>(await f.request(f.admin, '/admin/issue-config/type-schemes', 'POST',
    {name: 'Списания склада', memberIds: [replacement], defaultId: replacement}), 201);
  const settings = '/projects/' + f.main.id + '/issue-config';
  const config = await response<IssueConfigProject>(await f.request(f.admin, settings), 200);
  const {migrationId} = await response<{migrationId: string}>(await f.request(f.admin, settings, 'PUT', {
    version: config.version, typeSchemeId: scheme, prioritySchemeId: config.prioritySchemeId,
    typeReplacements: {[type.catalogueId!]: replacement},
  }), 200);

  await response(await f.request(f.admin, '/users/' + f.viewer.id, 'PATCH', {active: false}), 200);
  await f.db.pool.query(`INSERT INTO workflow_approval_reconciliations(id,moves)
    VALUES($1,jsonb_build_array(jsonb_build_object('projectId',$1::uuid))) ON CONFLICT (id) DO NOTHING`, [f.main.id]);
  const job = () => f.db.pool.query<{state: string; attempts: number; backing_off: boolean}>(
    'SELECT state,attempts,ready_at>now() AS backing_off FROM workflow_approval_reconciliations WHERE id=$1', [f.main.id],
  ).then(({rows}) => rows[0]!);
  const due = () => f.db.pool.query('UPDATE workflow_approval_reconciliations SET ready_at=now() WHERE id=$1', [f.main.id]);
  for (let attempt = 0; attempt < 10; attempt++) {
    await due();
    await runBatch(reconciler);
  }
  assert.deepEqual(await job(), {state: 'running', attempts: 10, backing_off: true});
  const warnings = f.app.get(DiagnosticTelemetry).recentLogs()
    .filter(log => log.event === 'issue_transfer_retry' && log.jobId === f.main.id);
  assert.deepEqual(warnings.map(log => [log.attempts, log.errorCode, log.inputCode]), [
    [1, 'APPROVAL_RECONCILIATION_FAILED', 'ISSUE_CONFIG_MIGRATING'], [8, 'APPROVAL_RECONCILIATION_FAILED', 'ISSUE_CONFIG_MIGRATING'],
  ]);
  assert.equal((await pendingRound(f, issue.key)).state, 'pending');

  const migration = () => f.db.pool.query<{state: string}>('SELECT state FROM issue_config_migrations WHERE id=$1', [migrationId])
    .then(({rows}) => rows[0]!.state);
  for (let portion = 0; portion < 20 && await migration() !== 'completed'; portion++) {
    await f.db.pool.query('UPDATE issue_config_migrations SET ready_at=now() WHERE id=$1', [migrationId]);
    await runBatch(migrations);
  }
  assert.equal(await migration(), 'completed');
  for (let portion = 0; portion < 5 && (await job()).state !== 'completed'; portion++) {
    await due();
    await runBatch(reconciler);
  }
  assert.equal((await job()).state, 'completed');
  const {items} = await response<{items: WorkflowApprovalRound[]}>(await f.request(f.admin, '/issues/' + issue.key + '/approvals'), 200);
  assert.equal(items.find(item => item.id === round.id)?.state, 'approved');
  const current = await response<Issue>(await f.request(f.admin, '/issues/' + issue.key), 200);
  assert.equal(current.statusId, done.id);
  const types = (await response<IssueOptions>(await f.request(f.admin, f.options), 200)).types;
  assert.equal(types.find(item => item.id === current.typeId)?.catalogueId, replacement);
});

test('a reactivated group member returns to the inbox and search without a new vote', {timeout: 300_000}, async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const groupId = await addGroup(f, 'Приёмка поставок', [f.member.id, f.viewer.id, f.admin.id]);
  const {review, done} = await configure(f, {approverIds: [], source: {kind: 'groups', groupIds: [groupId]}, requiredApprovals: 2});
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Согласовать замену поставщика упаковки', statusId: review.id}), 201);
  const round = await pendingRound(f, issue.key);
  assert.equal((await response<WorkflowApprovalRound>(await approve(f, f.viewer, issue.key, round.id), 201)).state, 'pending');
  const removed = () => f.db.pool.query<{user_id: string; removed: boolean}>(`SELECT user_id,removed_at IS NOT NULL AS removed
    FROM workflow_approval_people WHERE round_id=$1 AND user_id=ANY($2::uuid[]) ORDER BY user_id`, [round.id, [f.member.id, f.viewer.id]])
    .then(({rows}) => rows.map(row => row.removed));
  let member = f.member;
  const inbox = async () => (await response<{items: {key: string}[]}>(await f.request(member,
    '/projects/' + f.main.id + '/approvals?view=mine'), 200)).items.map(item => item.key);
  const search = async () => (await response<{items: {key: string}[]}>(await f.request(f.admin,
    '/query/search?' + new URLSearchParams({q: 'approver = ' + f.member.id + ' AND approvalStatus = pending'})), 200)).items.map(item => item.key);
  assert.equal(await waitFor(async()=> (await inbox()).includes(issue.key),20_000),true);
  assert.deepEqual(await inbox(), [issue.key]);

  for (const person of [f.member, f.viewer]) await response(await f.request(f.admin, '/users/' + person.id, 'PATCH', {active: false}), 200);
  assert.ok(await waitFor(async () => (await removed()).every(Boolean), 20_000), 'deactivated members leave the roster');
  assert.deepEqual(await search(), []);
  for (const person of [f.member, f.viewer]) await response(await f.request(f.admin, '/users/' + person.id, 'PATCH', {active: true}), 200);
  assert.ok(await waitFor(async () => !(await removed()).some(Boolean), 20_000), 'reactivated members return to the stored roster');
  member = await signIn(f, f.member);
  assert.deepEqual(await inbox(), [issue.key]);
  assert.deepEqual(await search(), [issue.key]);
  assert.equal((await response<WorkflowApprovalRound>(await approve(f, member, issue.key, round.id), 201)).state, 'approved');
  assert.equal((await response<Issue>(await f.request(f.admin, '/issues/' + issue.key), 200)).statusId, done.id);
});

test('N1 a publication portion with exclusions reads work item selections once', {timeout: 300_000}, async t => {
  const f = await issueFixture(t);
  const {review, route} = await configure(f, {exclude: ['authorId']});
  for (let n = 0; n < 40; n++)
    await response(await f.request(f.admin, f.list, 'POST', {title: 'Согласовать приёмку партии ' + n, statusId: review.id}), 201);
  const publisher = f.app.get(ApprovalPublicationWorker);
  await publisher.onModuleDestroy();
  await republish(f, route, {approverIds: [f.viewer.id, f.member.id, f.admin.id]});
  await f.db.pool.query('UPDATE workflow_approval_publications SET ready_at=now() WHERE id=$1', [f.main.id]);
  const {queries} = await captureApprovalPlanQueries(() => waitFor(() => runBatch(publisher), 20_000, 25));
  const {rows: [job]} = await f.db.pool.query<{processed: number}>('SELECT processed FROM workflow_approval_publications WHERE id=$1', [f.main.id]);
  assert.equal(job!.processed, 40);
  assert.equal(queries.filter(({text}) => text.includes('customfield_values')).length, 1, 'one selection read per portion');
  const {rows: rosters} = await f.db.pool.query<{people: string[]}>(`SELECT array_agg(p.user_id ORDER BY p.user_id) AS people
    FROM workflow_approval_rounds r JOIN workflow_approval_people p ON p.round_id=r.id AND p.removed_at IS NULL
    WHERE r.project_id=$1 AND r.state='pending' GROUP BY r.id`, [f.main.id]);
  assert.equal(rosters.length, 40);
  assert.ok(rosters.every(({people}) => people.length === 2 && !people.includes(f.admin.id)), 'the reporter stays excluded');
});
