import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomBytes} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {Client, type PoolClient} from 'pg';
import type {Issue, IssueOptions, WorkflowApprovalRound, WorkflowState} from '@taskcup/shared';
import {AccessService, tokenHash} from '../src/core';
import {ApprovalPublicationWorker} from '../src/modules/workflow/approval-publication';
import {ApprovalReconciliation} from '../src/modules/workflow/approval-reconciliation';
import {issueFixture, response} from './issues-fixture';
import {until} from './approval-common';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;

async function groupFixture(f: Fixture, size: number, projectId = f.main.id) {
  const {rows: [group]} = await f.db.pool.query<{id: string}>(
    "INSERT INTO permission_groups(name) VALUES('Приёмка, ' || gen_random_uuid()) RETURNING id");
  const people: string[] = [];
  for (let offset=0;offset<size;offset+=500) {
    const {rows} = await f.db.pool.query<{id: string}>(`WITH people AS (
    INSERT INTO users(name,email) SELECT 'Кладовщик смены № '||n,gen_random_uuid()||'@example.test'
    FROM generate_series(1,$1::integer) n RETURNING id,email
  ), projects AS (
    INSERT INTO project_members(project_id,user_id,role) SELECT $2,id,'viewer' FROM people
  ), verified AS (
    INSERT INTO mail_verified_addresses(user_id,email,verified_at) SELECT id,email,now() FROM people
    ) SELECT id FROM people`, [Math.min(size-offset,500), projectId]);
    people.push(...rows.map(row=>row.id));
  }
  people.sort();
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) SELECT $1,id FROM unnest($2::uuid[]) id',
    [group!.id,people]);
  return {id:group!.id,people};
}

async function draftFor(f: Fixture, groupId: string, projectId = f.main.id) {
  const route = '/projects/' + projectId + '/workflow';
  const {live,version} = await response<WorkflowState>(await f.request(f.admin,route),200);
  const {statuses} = await response<IssueOptions>(await f.request(f.admin,'/projects/' + projectId + '/issue-options'),200);
  const review = statuses.find(status => status.category==='in_progress')!;
  live.workflows[0]!.approvals = [{statusId:review.id,name:'Приёмка партии',approverIds:[],
    source:{kind:'groups',groupIds:[groupId]},requiredApprovals:2,
    approvedStatusId:statuses.find(status => status.category==='done')!.id,
    declinedStatusId:statuses.find(status => status.category==='todo')!.id}];
  return {route,review,scheme:live,save:() => f.request(f.admin,route+'/draft','PUT',{version,scheme:live})};
}

async function configure(f: Fixture, groupId: string, projectId = f.main.id) {
  const draft = await draftFor(f,groupId,projectId);
  const {version} = await response<WorkflowState>(await draft.save(),200);
  await response(await f.request(f.admin,draft.route+'/publish','POST',{version}),200);
  return draft.review;
}

async function roundFor(f: Fixture, key: string) {
  const url = '/issues/' + key + '/approvals';
  const {items: [round]} = await response<{items: WorkflowApprovalRound[]}>(await f.request(f.admin,url),200);
  assert.ok(round);
  return {round,url:url+'/'+round.id};
}

function deadline(t: Parameters<typeof issueFixture>[0]) {
  const previous = process.env.DATABASE_TRANSACTION_TIMEOUT_MS;
  process.env.DATABASE_TRANSACTION_TIMEOUT_MS = '1800';
  t.after(() => {
    if (previous === undefined) delete process.env.DATABASE_TRANSACTION_TIMEOUT_MS;
    else process.env.DATABASE_TRANSACTION_TIMEOUT_MS = previous;
  });
}

const transfer = (worker: object) => (worker as {transferBatch():Promise<boolean>}).transferBatch();

test('batch approval visibility respects nested product admission, account state and guest scope', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Проверка прав на поставку'}),201);
  const group = await groupFixture(f,5);
  const [approved,blocked,inactive,guest,otherGuest] = group.people as [string,string,string,string,string];
  const {pool} = f.db;
  const other = await f.project('NEXT');
  const {rows:[parent]} = await pool.query<{id:string}>(`
    INSERT INTO permission_groups(name,directory_product_access) VALUES('Доступ в продукт через дочернюю группу',true) RETURNING id`);
  await pool.query('INSERT INTO directory_sync_group_edges(parent_id,child_id) VALUES($1,$2)',[parent!.id,group.id]);
  await pool.query('DELETE FROM permission_group_members WHERE group_id=$1 AND user_id=$2',[group.id,blocked]);
  await pool.query('UPDATE users SET active=false WHERE id=$1',[inactive]);
  await pool.query('INSERT INTO policy_guests(user_id,project_id) VALUES($1,$2),($3,$4)',[guest,f.main.id,otherGuest,other.id]);
  await pool.query('UPDATE directory_policy SET product_access_required=true');
  const scope = {issueId:issue.id,projectId:f.main.id};
  const access = f.app.get(AccessService);
  const expected = [approved,guest].sort();
  assert.deepEqual((await access.readersOfIssue(scope,group.people)).sort(),expected);
  const batch = await access.readersOfIssues([{...scope,includeArchived:false,userIds:group.people}],pool);
  assert.deepEqual([...(batch.get(issue.id) ?? [])].sort(),expected);
});

test('a whole-transaction timeout backs off reconciliation and gives the next project its turn', {timeout: 60_000}, async t => {
  deadline(t);
  const f = await issueFixture(t);
  const worker = f.app.get(ApprovalReconciliation);
  await worker.onModuleDestroy();
  const main = await groupFixture(f,2);
  const other = await f.project('NEXT');
  const small = await groupFixture(f,2,other.id);
  const open = async (groupId: string, projectId: string) => {
    const status = await configure(f,groupId,projectId);
    const item = await response<Issue>(await f.request(f.admin,`/projects/${projectId}/issues`,'POST',
      {title:'Проверка комплектации и гарантийных документов',statusId:status.id}),201);
    const roundId = (await roundFor(f,item.key)).round.id;
    await eventually(()=>rosterCount(f,roundId),2);
    return roundId;
  };
  const largeRound = await open(main.id,f.main.id);
  const smallRound = await open(small.id,other.id);
  const {pool} = f.db;
  await pool.query(`DELETE FROM permission_group_members WHERE user_id=ANY($1::uuid[])`,[[main.people[0],small.people[0]]]);
  await pool.query(`CREATE FUNCTION test_slow_departure() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_sleep(2.1); RETURN NEW; END $$`);
  await pool.query(`CREATE TRIGGER test_slow_departure BEFORE UPDATE OF removed_at ON workflow_approval_people
    FOR EACH ROW WHEN (OLD.round_id='${largeRound}') EXECUTE FUNCTION test_slow_departure()`);
  await pool.query(`INSERT INTO workflow_approval_reconciliations(id,moves,created_at)
    SELECT id,jsonb_build_array(jsonb_build_object('projectId',id)),clock_timestamp()+n*interval '1 second'
    FROM unnest($1::uuid[]) WITH ORDINALITY p(id,n)`,[[f.main.id,other.id]]);
  await pool.query(`UPDATE workflow_approval_owners SET last_dispatch=CASE WHEN actor_id=$1 THEN -1 ELSE 0 END
    WHERE actor_id=ANY($2::uuid[])`,[f.main.id,[f.main.id,other.id]]);
  assert.equal(await transfer(worker),true);
  const {rows:[backoff]} = await pool.query(`SELECT attempts,ready_at>now() AS delayed,processed,round_budget
    FROM workflow_approval_reconciliations WHERE id=$1`,[f.main.id]);
  assert.deepEqual(backoff,{attempts:1,delayed:true,processed:0,round_budget:8});
  assert.equal(await rosterCount(f,largeRound),2,'the timed-out roster write rolled back');
  await pool.query('UPDATE workflow_approval_reconciliations SET ready_at=now() WHERE id=$1',[f.main.id]);
  assert.equal(await transfer(worker),true);
  assert.equal(await rosterCount(f,smallRound),1,'the neighbour has the next turn even when both jobs are ready');
  await pool.query('DROP TRIGGER test_slow_departure ON workflow_approval_people');
  assert.equal(await transfer(worker),true);
  assert.equal(await rosterCount(f,largeRound),1);
});

test('publication shrinks its budget after the transaction deadline and delivers one complete 5000-person round', {timeout: 120_000}, async t => {
  deadline(t);
  const f = await issueFixture(t);
  const small = await groupFixture(f,2);
  const reviewer = await configure(f,small.id);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Расширение комиссии',statusId:reviewer.id}),201);
  const worker = f.app.get(ApprovalPublicationWorker);
  await worker.onModuleDestroy();
  const full = await groupFixture(f,5000);
  const {pool} = f.db;
  await pool.query(`CREATE FUNCTION test_slow_publication() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF (SELECT count(*) FROM added) > 2500 THEN PERFORM pg_sleep(2.1); END IF; RETURN NULL; END $$`);
  await pool.query(`CREATE TRIGGER test_slow_publication AFTER INSERT ON workflow_approval_people
    REFERENCING NEW TABLE AS added FOR EACH STATEMENT EXECUTE FUNCTION test_slow_publication()`);
  await configure(f,full.id);
  const job = async () => (await pool.query<{state:string;attempts:number;roster_budget:number}>(`
    SELECT state,attempts,roster_budget FROM workflow_approval_publications WHERE id=$1`,[f.main.id])).rows[0]!;
  const advance = () => until(() => transfer(worker),20_000,25);
  const initial = await job();
  assert.equal(await advance(),true);
  assert.equal((await job()).attempts,1);
  assert.ok((await job()).roster_budget < initial.roster_budget);
  for (let turn=0;turn<20 && (await job()).state !== 'completed';turn++) {
    await pool.query('UPDATE workflow_approval_publications SET ready_at=now() WHERE id=$1',[f.main.id]);
    assert.equal(await advance(),true);
  }
  assert.equal((await job()).state,'completed');
  const {round} = await roundFor(f,issue.key);
  assert.equal(await rosterCount(f,round.id),5000);
  const {rows:[deliveries]} = await pool.query(`SELECT
    (SELECT count(*)::int FROM outbox_events WHERE type='workflow.approval.required' AND payload->>'approvalId'=$1) AS events,
    (SELECT count(*)::int FROM mail_delivery WHERE notice_template='workflow.approval.required' AND notice_reference=$1) AS mail`,[round.id]);
  assert.deepEqual(deliveries,{events:0,mail:5000});
});

async function eventually<T>(read: () => Promise<T>, expected: T) {
  const end = Date.now()+35_000;
  let result = await read();
  while (JSON.stringify(result)!==JSON.stringify(expected) && Date.now()<end) {
    await delay(200);
    result = await read();
  }
  assert.deepEqual(result,expected);
}

async function rosterCount(f: Fixture, roundId: string) {
  const {rows: [row]} = await f.db.pool.query<{count: number}>(`SELECT count(*)::int AS count
    FROM workflow_approval_people WHERE round_id=$1 AND removed_at IS NULL`,[roundId]);
  return row!.count;
}

async function voterSession(f: Fixture, id: string, providerId?: string) {
  const token = randomBytes(32).toString('hex');
  await f.db.pool.query(`INSERT INTO sessions(user_id,token_hash,expires_at,sso_provider_id)
    VALUES($1,$2,now()+interval '1 day',$3)`,[id,tokenHash(token),providerId ?? null]);
  return {id,cookie:'taskcup_session='+token};
}

test('oversize group configuration is rejected and directory growth does not block the neighbouring project', {timeout: 150_000}, async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const undersized = await groupFixture(f,5000);
  const oversized = await groupFixture(f,5001);
  const invalid = await draftFor(f,oversized.id);
  const rejected = await invalid.save();
  await t.test('reject configuration of 5001 people', async () => {
    const {error} = await response<{error:{code:string;message:string}}>(rejected,400);
    assert.equal(error.code,'APPROVAL_TOO_MANY_PEOPLE');
    const shared = await response<{id:string}>(await f.request(f.admin,'/admin/workflow-schemes','POST',
      {name:'Комиссия всех складов',description:'',scheme:invalid.scheme}),201);
    const attach = await response<{error:{code:string}}>(await f.request(f.admin,invalid.route+'/scheme','PUT',
      {schemeId:shared.id,moves:{}}),400);
    assert.equal(attach.error.code,'APPROVAL_TOO_MANY_PEOPLE');
    assert.match(error.message,/5000 approvers/);
  });
  const review = await configure(f,undersized.id);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Проверка комплектации',statusId:review.id}),201);
  const {round} = await roundFor(f,issue.key);
  await eventually(() => rosterCount(f,round.id),5000);
  const next = await f.project('NEXT');
  const small = await groupFixture(f,1,next.id);
  const nextReview = await configure(f,small.id,next.id);
  const neighbour = await response<Issue>(await f.request(f.admin,`/projects/${next.id}/issues`,'POST',
    {title:'Проверка для соседнего склада',statusId:nextReview.id}),201);
  const nextRound = (await roundFor(f,neighbour.key)).round;
  const membership = (group: string, user: string, method: 'PUT'|'DELETE') =>
    f.request(f.admin,`/permissions/directory/groups/${group}/members/${user}`,method);
  const staged = await draftFor(f,undersized.id);
  const saved = await response<WorkflowState>(await staged.save(),200);
  assert.equal((await membership(undersized.id,oversized.people[0]!,'PUT')).status,204);
  const published = await response<{error:{code:string}}>(await f.request(f.admin,staged.route+'/publish','POST',
    {version:saved.version}),400);
  assert.equal(published.error.code,'APPROVAL_TOO_MANY_PEOPLE');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')",[next.id,f.viewer.id]);
  assert.equal((await membership(small.id,f.viewer.id,'PUT')).status,204);
  await eventually(() => rosterCount(f,nextRound.id),2);
  await eventually(async () => (await roundFor(f,issue.key)).round.approverLimitExceeded,true);
  assert.equal((await roundFor(f,issue.key)).round.canVote,false);
  const parked = await response<Issue>(await f.request(f.admin,f.list,'POST',
    {title:'Приёмка с временно превышенным составом',statusId:review.id}),201);
  const parkedApproval = await roundFor(f,parked.key);
  await eventually(async () => (await roundFor(f,parked.key)).round.approverLimitExceeded,true);
  const blocked = await response<{error:{code:string}}>(await f.request(f.admin,parkedApproval.url+'/decision','POST',
    {decision:'approve'}),409);
  assert.equal(blocked.error.code,'APPROVAL_TOO_MANY_PEOPLE');
  assert.equal((await membership(undersized.id,undersized.people[1]!,'DELETE')).status,204);
  await eventually(async () => (await roundFor(f,issue.key)).round.approverLimitExceeded ?? false,false);
  await eventually(() => rosterCount(f,round.id),5000);
  const [leaving,creating] = await Promise.all([
    membership(undersized.id,oversized.people[0]!,'DELETE'),
    f.request(f.admin,f.list,'POST',{title:'Параллельная приёмка партии',statusId:review.id}),
  ]);
  assert.equal(leaving.status,204);
  const concurrent = await response<Issue>(creating,201);
  const parallelRound = (await roundFor(f,concurrent.key)).round;
  await eventually(async () => [await rosterCount(f,round.id),await rosterCount(f,parallelRound.id)],[4999,4999]);
});

test('a 5000-person round accepts a late vote and an atomic roster patch', {timeout: 120_000}, async t => {
  const f = await issueFixture(t);
  const {id,people} = await groupFixture(f,5000);
  const review = await configure(f,id);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Приёмка стеллажа',statusId:review.id}),201);
  const {round,url} = await roundFor(f,issue.key);
  const late = people.at(-1)!;
  const voter = await voterSession(f,late);
  const voted = await response<WorkflowApprovalRound>(await f.request(voter,url+'/decision','POST',{decision:'approve'}),201);
  const many = await response<WorkflowApprovalRound>(await f.request(f.admin,url+'/people','PATCH',
    {version:voted.version,removeExcept:people.slice(1)}),200);
  assert.equal(await rosterCount(f,round.id),4999);
  const kept = people.slice(-2);
  const patch = {version:many.version,removeExcept:kept};
  assert.equal((await f.request(voter,url+'/people','PATCH',patch)).status,403);
  const revised = await response<WorkflowApprovalRound>(await f.request(f.admin,url+'/people','PATCH',patch),200);
  assert.deepEqual(revised.approvals.map(person => person.id).sort(),kept);
  assert.equal(revised.approvals.find(person => person.id===late)?.decision,'approve');
  await eventually(() => rosterCount(f,round.id),2);
  assert.equal((await f.request(f.admin,url+'/people','PATCH',patch)).status,409);
  assert.equal((await f.request(f.admin,url+'/people','PATCH',{version:revised.version,add:['мусор']})).status,400);
  const newcomer = (await groupFixture(f,1)).people[0]!;
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await response(await f.request(f.admin,`/permissions/directory/groups/${id}/members/${newcomer}`,'PUT'),204);
  await eventually(() => rosterCount(f,round.id),3);
  assert.equal((await roundFor(f,issue.key)).round.approverLimitExceeded ?? false,false);
  await response(await f.request(await voterSession(f,newcomer),url+'/decision','POST',{decision:'approve'}),201);
});

for (const size of [2000,5000]) {
  test(`20 simultaneous votes on a ${size}-person round leave the roster to reconciliation`, {timeout: 120_000}, async t => {
    const f = await issueFixture(t);
    await f.app.get(ApprovalReconciliation).onModuleDestroy();
    const {pool} = f.db;
    const {id,people} = await groupFixture(f,size);
    const draft = await draftFor(f,id);
    const step = draft.scheme.workflows[0]!.approvals![0]!;
    step.requiredApprovals = 21;
    const {version} = await response<WorkflowState>(await draft.save(),200);
    await response(await f.request(f.admin,draft.route+'/publish','POST',{version}),200);
    const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',
      {title:'Согласовать приёмку оборудования после инвентаризации',statusId:draft.review.id}),201);
    const {round,url} = await roundFor(f,issue.key);
    await eventually(()=>rosterCount(f,round.id),size);
    const departed = people[0]!;
    const newcomer = (await groupFixture(f,1)).people[0]!;
    await pool.query('DELETE FROM permission_group_members WHERE group_id=$1 AND user_id=$2',[id,departed]);
    await pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)',[id,newcomer]);

    const sign = (voter: Awaited<ReturnType<typeof voterSession>>) =>
      f.request(voter,url+'/decision','POST',{decision:'approve'});
    const voters = await Promise.all(people.slice(-20).map(person => voterSession(f,person)));
    const results = await Promise.all(voters.map(sign));
    const codes = results.map(result => result.status);
    t.diagnostic('20 simultaneous vote statuses: '+codes.join(', '));
    const votes = await Promise.all(results.map(result => result.json() as Promise<WorkflowApprovalRound>));
    assert.deepEqual(codes,Array(20).fill(201));
    assert.ok(votes.every(vote => vote.state==='pending' && !vote.canVote && !vote.needsApprovers));
    const preview = votes[0]!;
    assert.ok(preview.approvalsCursor);
    const page = await response<{items:WorkflowApprovalRound['approvals']}>(await f.request(f.admin,
      url+'/participants?'+new URLSearchParams({cursor:preview.approvalsCursor,limit:'1'})),200);
    assert.equal(page.items.length,1);
    assert.ok(!preview.approvals.some(person => person.id===page.items[0]!.id));
    const {rows:[projection]} = await pool.query<{departed:boolean;newcomer:boolean}>(`SELECT
      $2=ANY(approver_ids) AS departed,$3=ANY(approver_ids) AS newcomer
      FROM workflow_approval_search WHERE round_id=$1`,[round.id,departed,newcomer]);
    assert.deepEqual(projection,{departed:true,newcomer:false},'pending votes leave the roster projection to reconciliation');
    await response(await sign(await voterSession(f,departed)),403);

    const last = await voterSession(f,newcomer);
    const final = (await Promise.all([sign(last),sign(last)])).sort((a,b) => a.status-b.status);
    assert.deepEqual(final.map(result => result.status),[201,409]);
    assert.equal((await response<WorkflowApprovalRound>(final[0]!,201)).state,'approved');
    assert.equal((await response<{error:{code:string}}>(final[1]!,409)).error.code,'APPROVAL_STALE');
    const {rows: decided} = await pool.query<{user_id:string}>(`SELECT user_id FROM workflow_approval_people
      WHERE round_id=$1 AND removed_at IS NULL AND decision='approve' ORDER BY user_id`,[round.id]);
    assert.deepEqual(decided.map(row => row.user_id),[...people.slice(-20),newcomer].sort());
    assert.equal((await response<Issue>(await f.request(f.admin,'/issues/'+issue.key),200)).statusId,step.approvedStatusId);
  });
}

test('a group vote rechecks its eligibility when an issue edit excludes the voter in flight', {timeout: 60_000}, async t => {
  const f = await issueFixture(t);
  const {pool} = f.db;
  const {id,people:[first,second]} = await groupFixture(f,2);
  const draft = await draftFor(f,id);
  draft.scheme.workflows[0]!.approvals![0]!.exclude = ['assigneeId'];
  const {version} = await response<WorkflowState>(await draft.save(),200);
  await response(await f.request(f.admin,draft.route+'/publish','POST',{version}),200);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',
    {title:'Утвердить передачу оборудования',statusId:draft.review.id}),201);
  const {round,url} = await roundFor(f,issue.key);
  const [voter,other] = await Promise.all([voterSession(f,first!),voterSession(f,second!)]);
  const sign = (person: typeof voter) => f.request(person,url+'/decision','POST',{decision:'approve'});
  const editor = new Client({connectionString:pool.options.connectionString});
  await editor.connect();
  await editor.query('BEGIN');
  await editor.query('UPDATE issues SET assignee_id=$2 WHERE id=$1',[issue.id,voter.id]);
  const pending = sign(voter);
  try {
    await eventually(async () => !!(await pool.query(`SELECT FROM pg_stat_activity WHERE datname=current_database()
      AND wait_event_type='Lock' AND query LIKE '%SELECT id FROM issues WHERE id=%FOR UPDATE'`)).rowCount,true);
    await editor.query('COMMIT');
  } finally {
    await editor.end();
    await response(await pending,403);
  }
  const accepted = await response<WorkflowApprovalRound>(await sign(other),201);
  assert.equal(accepted.state,'pending');
  assert.equal(accepted.needsApprovers,true);
  assert.deepEqual(accepted.approvals.map(person => [person.id,person.decision]),[[other.id,'approve']]);
  assert.equal((await pool.query(`SELECT FROM workflow_approval_people
    WHERE round_id=$1 AND user_id=$2 AND decision IS NOT NULL`,[round.id,voter.id])).rowCount,0);
});

test('a group vote waiting behind membership revocation is forbidden', {timeout: 60_000}, async t => {
  const f = await issueFixture(t);
  const {pool} = f.db;
  const {id,people:[first,second]} = await groupFixture(f,2);
  const review = await configure(f,id);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',
    {title:'Утвердить отгрузку после смены комиссии',statusId:review.id}),201);
  const {round,url} = await roundFor(f,issue.key);
  const [voter,other] = await Promise.all([voterSession(f,first!),voterSession(f,second!)]);
  const sign = (person: typeof voter) => f.request(person,url+'/decision','POST',{decision:'approve'});
  const editor = new Client({connectionString:pool.options.connectionString});
  await editor.connect();
  await editor.query('BEGIN');
  // A permission change takes the exclusive lock through AccessService, which also advances the epoch.
  await f.app.get(AccessService).lockPermissionChanges(editor as unknown as PoolClient);
  const pending = sign(voter);
  try {
    await eventually(async () => !!(await pool.query(`SELECT FROM pg_stat_activity WHERE datname=current_database()
      AND wait_event_type='Lock' AND query='SELECT pg_advisory_xact_lock_shared(740301)'`)).rowCount,true);
    await editor.query('DELETE FROM permission_group_members WHERE group_id=$1 AND user_id=$2',[id,voter.id]);
    await editor.query('COMMIT');
  } finally {
    await editor.end();
    await response(await pending,403);
  }
  const accepted = await response<WorkflowApprovalRound>(await sign(other),201);
  assert.equal(accepted.state,'pending');
  assert.ok(accepted.needsApprovers);
  assert.equal((await pool.query(`SELECT FROM workflow_approval_people
    WHERE round_id=$1 AND user_id=$2 AND decision IS NOT NULL`,[round.id,voter.id])).rowCount,0);
});

test('a group departure during initial roster storage is reflected in the committed round', {timeout: 60_000}, async t => {
  const f = await issueFixture(t);
  const {pool} = f.db;
  await pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const group = await groupFixture(f,2);
  const review = await configure(f,group.id);
  const gate = new Client({connectionString:pool.options.connectionString});
  await gate.connect();
  await gate.query("SELECT pg_advisory_lock(hashtext('test.initial_roster'))");
  await pool.query(`CREATE FUNCTION test_slow_initial_roster() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF EXISTS (SELECT FROM roster) THEN PERFORM pg_advisory_xact_lock(hashtext('test.initial_roster')); END IF;
    RETURN NULL; END $$`);
  await pool.query(`CREATE TRIGGER test_slow_initial_roster AFTER INSERT ON workflow_approval_people
    REFERENCING NEW TABLE AS roster FOR EACH STATEMENT EXECUTE FUNCTION test_slow_initial_roster()`);
  const created = f.request(f.admin,f.list,'POST',{title:'Согласование при передаче смены',statusId:review.id});
  try {
    await eventually(async () => !!(await pool.query(`SELECT FROM pg_stat_activity WHERE datname=current_database()
      AND wait_event_type='Lock' AND query LIKE '%INSERT INTO workflow_approval_people%'
      AND pid<>pg_backend_pid()`)).rowCount,true);
    const removed = await f.request(f.admin,`/permissions/directory/groups/${group.id}/members/${group.people[0]}`,'DELETE');
    assert.equal(removed.status,204);
  } finally { await gate.end(); }
  const issue = await response<Issue>(await created,201);
  const {round} = await roundFor(f,issue.key);
  await eventually(() => rosterCount(f,round.id),1);
  assert.deepEqual((await roundFor(f,issue.key)).round.approvals.map(person=>person.id),group.people.slice(1));
});

test('a queued directory edit leaves the shared permission lock available to neighbouring writes', {timeout: 60_000}, async t => {
  const f = await issueFixture(t);
  const {pool} = f.db;
  await pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const group = await groupFixture(f,1);
  const other = await f.project('NEXT');
  const holder = new Client({connectionString:pool.options.connectionString});
  await holder.connect();
  await holder.query('BEGIN');
  await holder.query('SELECT pg_advisory_xact_lock_shared(740301)');
  const edit = f.request(f.admin, `/permissions/directory/groups/${group.id}/members/${f.viewer.id}`, 'PUT');
  try {
    await eventually(async () => !!(await pool.query(`SELECT FROM pg_stat_activity WHERE datname=current_database()
      AND query LIKE '%advisory_xact_lock(740301)%' AND pid<>pg_backend_pid()`)).rowCount,true);
    const writes = await Promise.all([f.main,other].map(project => f.request(f.admin,`/projects/${project.id}/issues`,'POST',
      {title:'Приёмка на соседнем складе'})));
    assert.deepEqual(writes.map(result => result.status),[201,201]);
  } finally {
    await holder.end();
    await response(await edit,204);
  }
});

test('a 5001-member group with eleven eligible approvers can be published, rebuilt and voted on', {timeout: 120_000}, async t => {
  const f = await issueFixture(t);
  const {pool} = f.db;
  const group = await groupFixture(f,5001);
  const [voter,...eligible] = group.people.slice(0,11);
  const readOnly = group.people[1011]!;
  await pool.query('UPDATE users SET active=false WHERE id=ANY($1::uuid[])',[group.people.slice(11,1011)]);
  await pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=ANY($2::uuid[])',
    [f.main.id,group.people.slice(2011)]);
  await pool.query("UPDATE project_members SET role='member' WHERE project_id=$1 AND user_id=ANY($2::uuid[])",
    [f.main.id,[voter,...eligible]]);
  await pool.query(`UPDATE permission_extension_rules SET principals=ARRAY['role:member','role:admin']
    WHERE action='workflow.approval.vote' AND scheme_id=(SELECT permission_scheme_id FROM projects WHERE id=$1)`,[f.main.id]);
  const review = await configure(f,group.id);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Согласовать приёмку оборудования',statusId:review.id}),201);
  const before = await roundFor(f,issue.key);
  await eventually(()=>rosterCount(f,before.round.id),11);
  const draft = await draftFor(f,group.id);
  draft.scheme.workflows[0]!.approvals![0]!.name = 'Повторная приёмка оборудования';
  const {version} = await response<WorkflowState>(await draft.save(),200);
  await response(await f.request(f.admin,draft.route+'/publish','POST',{version}),200);
  await eventually(async () => (await roundFor(f,issue.key)).round.name,'Повторная приёмка оборудования');
  const after = await roundFor(f,issue.key);
  assert.equal(after.round.approverLimitExceeded ?? false,false);
  assert.deepEqual(after.round.approvals.map(person => person.id).sort(),[voter!,...eligible]);
  await response(await f.request(await voterSession(f,readOnly),after.url+'/decision','POST',{decision:'approve'}),403);
  await response(await f.request(await voterSession(f,voter!),after.url+'/decision','POST',{decision:'approve'}),201);
});

for (const shrink of ['nesting','SCIM','deactivation'] as const) {
  test(`an over-limit round recovers after group shrink through ${shrink}`, {timeout: 90_000}, async t => {
    const f = await issueFixture(t);
    const {pool} = f.db;
    await pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
    const group = await groupFixture(f,5000);
    const extra = await groupFixture(f,1);
    const review = await configure(f,group.id);
    const create = () => f.request(f.admin,f.list,'POST',{title:'Согласовать приёмку тары',statusId:review.id})
      .then(result => response<Issue>(result,201));
    const membership = () => f.request(f.admin,`/permissions/directory/groups/${group.id}/members/${extra.people[0]}`,'PUT');
    let issue: Issue | undefined;
    let providerId: string | undefined;
    let remove: () => Promise<Response>;
    if (shrink==='nesting') {
      issue = await create();
      const url = `/directory-sync/groups/${group.id}/children/${extra.id}`;
      await response(await f.request(f.admin,url,'PUT'),204);
      const {key} = issue;
      await eventually(async () => (await roundFor(f,key)).round.approverLimitExceeded,true);
      remove = () => f.request(f.admin,url,'DELETE');
    } else if (shrink==='SCIM') {
      const secret = 'trk_' + randomBytes(32).toString('base64url');
      const {rows:[account]} = await pool.query<{id:string}>(`INSERT INTO users(email,name,service_account)
        VALUES('scim@service.invalid','Каталог склада',true) RETURNING id`);
      await pool.query(`INSERT INTO api_tokens(owner_id,name,scopes,expires_at,token_hash)
        VALUES($1,'Каталог склада',ARRAY['directory:provision'],now()+interval '1 day',$2)`,[account!.id,tokenHash(secret)]);
      const {rows:[source]} = await pool.query<{id:string}>(`INSERT INTO directory_sync_sources
        (name,provider,config,enabled,service_account_id,max_deactivation_percent)
        VALUES('Каталог склада','scim','{}',true,$1,100) RETURNING id`,[account!.id]);
      await pool.query('INSERT INTO directory_sync_groups(source_id,group_id) VALUES($1,$2)',[source!.id,group.id]);
      await pool.query(`INSERT INTO directory_sync_users(source_id,user_id,external_id,profile)
        SELECT $1,id,id::text,jsonb_build_object('userName',email) FROM users WHERE id=ANY($2::uuid[])`,
      [source!.id,[...group.people,...extra.people]]);
      const {rows:[provider]} = await pool.query<{id:string}>(`INSERT INTO sso_providers(name,protocol,config,enabled)
        VALUES('SSO склада','oidc','{}',true) RETURNING id`);
      providerId = provider!.id;
      await pool.query('INSERT INTO sso_identities(provider_id,subject,user_id) VALUES($1,$2::uuid::text,$2)',[providerId,group.people[0]]);
      await pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)',[group.id,extra.people[0]]);
      remove = () => fetch(f.base+'/scim/v2/Groups/'+group.id,{
        method:'PATCH',headers:{authorization:'Bearer '+secret,'content-type':'application/scim+json',accept:'application/scim+json'},
        body:JSON.stringify({schemas:['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
          Operations:[{op:'remove',path:`members[value eq "${extra.people[0]}"]`}]}),
      });
    } else {
      await response(await membership(),204);
      remove = () => f.request(f.admin,'/users/'+extra.people[0],'PATCH',{active:false});
    }
    issue ??= await create();
    const {round,url} = await roundFor(f,issue.key);
    await eventually(async () => (await roundFor(f,issue.key)).round.approverLimitExceeded,true);
    await eventually(async () => !!(await pool.query(`SELECT 1 FROM outbox_consumers
      WHERE consumer='workflow.approval.reconciliation' AND writer_xid >= (
        SELECT writer_xid FROM outbox_events WHERE type='issue.created' AND payload->>'issueId'=$1
        ORDER BY position DESC LIMIT 1)`,[issue.id])).rowCount,true);
    await response(await remove(),shrink==='nesting' ? 204 : 200);
    await eventually(async () => (await roundFor(f,issue.key)).round.approverLimitExceeded ?? false,false);
    assert.equal(await rosterCount(f,round.id),5000);
    await response(await f.request(await voterSession(f,group.people[0]!,providerId),url+'/decision','POST',{decision:'approve'}),201);
  });
}

for (const size of [2000,5000]) {
  test(`all ${size} approvers receive mail and in-app notices and automation sees the complete roster`, {timeout: 180_000}, async t => {
    const f = await issueFixture(t);
    const {id} = await groupFixture(f,size);
    const review = await configure(f,id);
    await f.db.pool.query(`INSERT INTO automation_rules(name,actor_id,owner_id,project_id,project_ids,enabled,notify_on_error,trigger,steps)
      VALUES('Приёмка склада',$1,$1,$2,ARRAY[$2]::uuid[],true,false,$3,$4)`,[f.admin.id,f.main.id,
      JSON.stringify({kind:'events',events:['workflow.approval.required']}),
      JSON.stringify([{kind:'comment',body:'Согласующих: {{approval.addedApprovers.size}}.'}])]);
    for (const notify of [true,false]) {
      await t.test('bulk create with notify=' + notify, async () => {
        const {items} = await response<{items:{issue?:Issue;errorCode?:string}[]}>(await f.request(f.admin,'/bulk/create','POST',
          {notify,items:[{projectId:f.main.id,fields:{title:'Сверка оборудования',statusId:review.id}}]}),201);
        const issue = items[0]?.issue;
        assert.ok(issue,JSON.stringify(items[0]));
        const {round} = await roundFor(f,issue.key);
        await eventually(() => rosterCount(f,round.id),size);
        const counts = async () => (await f.db.pool.query<{bell:number;mail:number}>(`SELECT
          (SELECT count(DISTINCT n.user_id)::int FROM notifications n JOIN notification_changes c ON c.notification_id=n.id
            WHERE n.issue_id=$1 AND c.changes @> '[{"fields":["approvalRequested"]}]') AS bell,
          (SELECT count(DISTINCT user_id)::int FROM mail_delivery WHERE notice_template='workflow.approval.required'
            AND notice_reference=$2) AS mail`,[issue.id,round.id])).rows[0];
        if (notify) {
          await eventually(counts,{bell:size,mail:size});
          await eventually(async () => (await f.db.pool.query<{body:string}>('SELECT body FROM issue_comments WHERE issue_id=$1',
            [issue.id])).rows.map(row => row.body),[`Согласующих: ${size}.`]);
        } else {
          // The full roster is committed. A watermark ensures the durable mail consumer passed creation.
          await eventually(async () => (await f.db.pool.query(`SELECT 1 FROM outbox_consumers
            WHERE consumer='workflow.approval.notices' AND writer_xid >= (SELECT max(added_xid::text::numeric)::text::xid8
              FROM workflow_approval_people WHERE round_id=$1)`,[round.id])).rowCount===1,true);
          assert.deepEqual(await counts(),{bell:0,mail:0});
        }
      });
    }
  });
}
