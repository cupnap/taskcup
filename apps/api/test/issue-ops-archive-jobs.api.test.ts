import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import type {Issue, IssueOpsArchiveJob} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

test('archive job counts unavailable and newly hidden targets without returning keys', async t => {
  const {request,admin,member,viewer,main,list,db} = await issueFixture(t);
  const create = (title: string) => request(member,list,'POST',{title}).then(r => response<Issue>(r,201));
  const first = await create('Сверить реестр накладных');
  const hidden = await create('Проверка доступа к договору');
  const stale = await create('Согласование поставки');
  const {rows:[level]} = await db.pool.query<{id:string}>(
    "INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Закрытая проверка',ARRAY['user:' || $2::text]) RETURNING id",
    [main.id,viewer.id],
  );
  await db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1',[hidden.id, level!.id]);
  const endpoint = '/projects/' + main.id + '/issue-ops/archive';
  const enqueue = (keys: string[]) => request(admin,endpoint+'/bulk','POST',{keys});
  await rejected(await enqueue([hidden.key]),404,'NOT_FOUND');
  await rejected(await enqueue(['SHIP-999']),404,'NOT_FOUND');
  const pause = await db.pool.connect();
  let queued: IssueOpsArchiveJob;
  try {
    await pause.query('BEGIN');
    await pause.query("SELECT pg_advisory_xact_lock(hashtext('issue-ops.archive-jobs'))");
    queued = await response<IssueOpsArchiveJob>(await enqueue([first.key,hidden.key,stale.key,'SHIP-999']),202);
    await db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1',[stale.id, level!.id]);
  } finally {
    await pause.query('ROLLBACK');
    pause.release();
  }
  assert.deepEqual(queued,{id:queued.id,state:'queued',total:4,processed:2,archived:0,skipped:2,errorCode:null});
  let progress: IssueOpsArchiveJob = queued;
  for (let wait=0; wait<100 && progress.state!=='completed'; wait++) {
    await delay(35);
    progress = await response<IssueOpsArchiveJob>(await request(admin,endpoint+'/jobs/'+queued.id),200);
  }
  assert.deepEqual(progress,{id:queued.id,state:'completed',total:4,processed:4,archived:1,skipped:3,errorCode:null});
  assert.ok((await response<Issue>(await request(member,'/issues/'+first.key),200)).archivedAt);
  for (const key of [hidden.key,stale.key])
    assert.equal((await response<Issue>(await request(viewer,'/issues/'+key),200)).archivedAt,undefined);
});

test('queued archive cancellation checks ownership, accepts repeat requests, and stops the worker', async t => {
  const {request,admin,member,viewer,outsider,main,list,db} = await issueFixture(t);
  const issue = await response<Issue>(await request(member,list,'POST',{title:'Оставить в работе после отмены'}),201);
  await db.pool.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'admin')",[main.id,outsider.id]);
  const endpoint = '/projects/' + main.id + '/issue-ops/archive';
  const pause = await db.pool.connect();
  let job: IssueOpsArchiveJob;
  try {
    await pause.query('BEGIN');
    await pause.query("SELECT pg_advisory_xact_lock(hashtext('issue-ops.archive-jobs'))");
    job = await response<IssueOpsArchiveJob>(await request(admin,endpoint+'/bulk','POST',{keys:[issue.key]}),202);
    const cancel = endpoint+'/jobs/'+job.id+'/cancel';
    const canceled = {...job,state:'cancelled'};
    assert.deepEqual(await response(await request(admin,cancel,'POST'),200),canceled);
    assert.deepEqual(await response(await request(admin,cancel,'POST'),200),canceled);
    await rejected(await request(viewer,cancel,'POST'),403,'FORBIDDEN');
    await rejected(await request(outsider,cancel,'POST'),404,'NOT_FOUND');
    await rejected(await request(admin,endpoint+'/jobs/'+randomUUID()+'/cancel','POST'),404,'NOT_FOUND');
    await rejected(await request(admin,endpoint+'/jobs/не-uuid/cancel','POST'),400,'INVALID_INPUT');
    await rejected(await request(admin,cancel,'POST',{cancel:'нет'}),400,'INVALID_INPUT');
  } finally {
    await pause.query('ROLLBACK');
    pause.release();
  }
  for (let wait=0; wait<100; wait++) {
    const {rowCount} = await db.pool.query('SELECT 1 FROM issue_ops_archive_targets WHERE job_id=$1',[job.id]);
    if (!rowCount) break;
    await delay(35);
  }
  assert.equal((await db.pool.query('SELECT 1 FROM issue_ops_archive_targets WHERE job_id=$1',[job.id])).rowCount,0);
  assert.equal((await response<Issue>(await request(member,'/issues/'+issue.key),200)).archivedAt,undefined);
  assert.equal((await db.pool.query("SELECT FROM outbox_events WHERE type='issue-ops.bulk.archived'")).rowCount,0);
});

test('cancelling a running archive retains the committed batch and skips the locked batch', async t => {
  const {request,admin,member,main,list,db} = await issueFixture(t);
  const exemplar = await response<Issue>(await request(member,list,'POST',{title:'Сводка по контрактам'}),201);
  await db.pool.query(`
    INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id,labels)
    SELECT project_id,n,'Накладная ' || n,type_id,status_id,priority_id,author_id,ARRAY['отгрузка']
    FROM issues CROSS JOIN generate_series(2,502) n WHERE id=$1`,[exemplar.id]);
  const endpoint = '/projects/' + main.id + '/issue-ops/archive';
  const blocker = await db.pool.connect();
  let job: IssueOpsArchiveJob;
  let blockedNumber: number;
  try {
    await blocker.query('BEGIN');
    const {rows:[blocked]} = await blocker.query<{number:number}>(
      "SELECT number FROM issues WHERE project_id=$1 AND labels=ARRAY['отгрузка'] ORDER BY id DESC LIMIT 1 FOR UPDATE",
      [main.id],
    );
    assert.ok(blocked);
    blockedNumber = blocked.number;
    job = await response<IssueOpsArchiveJob>(await request(admin,endpoint+'/bulk','POST',{tql:'labels = "отгрузка"'}),202);
    let current = job;
    for (let wait=0; wait<100 && current.processed<500; wait++) {
      await delay(35);
      current = await response<IssueOpsArchiveJob>(await request(admin,endpoint+'/jobs/'+job.id),200);
    }
    assert.deepEqual([current.state,current.archived,current.total],['running',500,501]);
    const canceled = await response<IssueOpsArchiveJob>(await request(admin,endpoint+'/jobs/'+job.id+'/cancel','POST'),200);
    assert.deepEqual(canceled,{id:job.id,state:'cancelled',total:501,processed:500,archived:500,skipped:0,errorCode:null});
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  assert.equal((await response<Issue>(await request(member,'/issues/SHIP-'+blockedNumber),200)).archivedAt,undefined);
  assert.equal((await db.pool.query('SELECT 1 FROM issues WHERE project_id=$1 AND archived_at IS NOT NULL',[main.id])).rowCount,500);
});
