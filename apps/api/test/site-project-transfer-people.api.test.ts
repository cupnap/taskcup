import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import {
  siteProjectImportJobSchema, type SiteProjectUserMapping,
} from '@taskcup/shared';
import { createApp } from '../src/bootstrap';
import { ProjectTransferWorker } from '../src/modules/site-export/project-worker';
import { issueFixture, rejected, response } from './issues-fixture';
import { projectImportStatus, uploadPeopleArchive, waitFor } from './site-project-transfer-fixture';

async function peopleArchive(t:TestContext,sysadmin = false,pause = false,archivedEmail?:string) {
  let startWorker = () => {};
  const f = await issueFixture(t,async () => {
    const app = await createApp();
    if (pause) {
      const worker = app.get(ProjectTransferWorker);
      startWorker = worker.onApplicationBootstrap.bind(worker);
      t.mock.method(worker,'onApplicationBootstrap',() => undefined);
    }
    return app;
  });
  if (sysadmin) await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  return {...await uploadPeopleArchive(f,archivedEmail),startWorker};
}

test('project archive rejects foreign and unknown existing authors and accepts an explicit self mapping',async t=>{
  const f = await peopleArchive(t);
  for (const userId of [f.outsider.id,randomUUID()]) {
    await rejected(await f.submit([{sourceId:f.member.id,choice:'existing',userId}]),400,'INVALID_INPUT');
  }
  await f.complete([{sourceId:f.member.id,choice:'existing',userId:f.admin.id}]);
  assert.deepEqual((await f.authors()).map(({kind,id})=>[kind,id]),
    ['attachment','comment','history','worklog'].map(kind=>[kind,f.admin.id]));
});

test('project archive preview hides foreign ID matches and imports their records under an inactive author',async t=>{
  const f = await peopleArchive(t);
  const person = (await f.preview()).people?.find(({sourceId})=>sourceId===f.member.id);
  assert.equal(person?.suggestedUserId,null);
  await f.complete();
  const authors = await f.authors();
  assert.deepEqual(authors.map(({kind,active})=>[kind,active]),
    ['attachment','comment','history','worklog'].map(kind=>[kind,false]));
  assert.equal(new Set(authors.map(({id})=>id)).size,1);
  assert.ok(authors.every(({id})=>id!==f.member.id));
});

test('system user administrators can remap all archived authors and restore attachment contents',async t=>{
  const f = await peopleArchive(t,true);
  assert.equal((await f.preview()).people?.find(({sourceId})=>sourceId===f.member.id)?.suggestedUserId,f.member.id);
  await f.complete([{sourceId:f.member.id,choice:'existing',userId:f.outsider.id}]);
  assert.deepEqual((await f.authors()).map(({kind,id})=>[kind,id]),
    ['attachment','comment','history','worklog'].map(kind=>[kind,f.outsider.id]));
  const {rows:[file]} = await f.db.pool.query<{id:string}>(`
    SELECT a.id FROM issue_attachments a JOIN issues i ON i.id=a.issue_id WHERE i.project_id=$1`,[f.target.id]);
  const download = await f.request(f.admin,'/issues/'+f.target.key+'-1/attachments/'+file!.id);
  assert.equal(download.status,200);
  assert.equal(await download.text(),f.content);
});

test('a project admin imports archived authors as placeholders and leaves the address available to invite',async t=>{
  const email = 'novyi.sotrudnik.'+randomUUID()+'@example.test';
  const f = await peopleArchive(t,false,false,email);
  await rejected(await f.submit([{sourceId:'invalid',choice:'inactive'}]),400,'INVALID_INPUT');
  await f.complete([{sourceId:f.sourceId,choice:'inactive'}]);

  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.outsider.id]);
  const invite = await response<{userId:string}>(await f.request(f.outsider,'/invites','POST',{
    email,name:'Новый сотрудник',
  }),201);
  const authors = await f.authors();
  assert.deepEqual(authors.map(({kind,active,status})=>[kind,active,status]),
    ['attachment','comment','history','worklog'].map(kind=>[kind,false,'inactive']));
  assert.equal(new Set(authors.map(({id})=>id)).size,1);
  assert.match(authors[0]!.email,/@taskcup\.invalid$/);
  assert.notEqual(authors[0]!.id,invite.userId);
});

test('a system user administrator can import an inactive author at the archived address',async t=>{
  const email = 'novyi.sotrudnik.'+randomUUID()+'@example.test';
  const f = await peopleArchive(t,true,false,email);
  await f.complete([{sourceId:f.sourceId,choice:'inactive'}]);
  const authors = await f.authors();
  assert.deepEqual(authors.map(({kind,active,status,email})=>[kind,active,status,email]),
    ['attachment','comment','history','worklog'].map(kind=>[kind,false,'inactive',email]));
  assert.equal(new Set(authors.map(({id})=>id)).size,1);
});

test('a queued archive cannot reserve an address after user management is revoked',async t=>{
  const email = 'novyi.sotrudnik.'+randomUUID()+'@example.test';
  const f = await peopleArchive(t,true,true,email);
  const job = siteProjectImportJobSchema.parse(await response(
    await f.submit([{sourceId:f.sourceId,choice:'inactive'}]),202));
  await f.db.pool.query('UPDATE users SET sysadmin=false WHERE id=$1',[f.admin.id]);
  f.startWorker();
  const finished = await waitFor('refused project import',30_000,async () => {
    const status = await projectImportStatus(f,f.target.id,job.id);
    return status.state==='failed' || status.state==='completed' ? status : undefined;
  });
  assert.equal(finished.state,'failed');
  assert.equal(finished.errorCode,'SITE_PROJECT_IMPORT_AUTH');
  assert.equal((await f.db.pool.query('SELECT FROM users WHERE email=$1',[email])).rowCount,0);
  assert.equal((await f.db.pool.query('SELECT FROM issues WHERE project_id=$1',[f.target.id])).rowCount,0);
});

for (const timing of ['after preview','after queueing'] as const) {
  test('project archive refuses foreign authors '+timing+' when user management is revoked',async t=>{
    const paused = timing==='after queueing';
    const f = await peopleArchive(t,true,paused);
    await f.preview();
    const choices:SiteProjectUserMapping[] = [{sourceId:f.member.id,choice:'existing',userId:f.outsider.id}];
    const job = paused ? siteProjectImportJobSchema.parse(await response(await f.submit(choices),202)) : undefined;
    await f.db.pool.query('UPDATE users SET sysadmin=false WHERE id=$1',[f.admin.id]);
    if (job) {
      f.startWorker();
      const failed = await waitFor('refused project import',30_000,async () => {
        const status = await projectImportStatus(f,f.target.id,job.id);
        return status.state==='failed' || status.state==='completed' ? status : undefined;
      });
      assert.equal(failed.state,'failed');
      assert.equal(failed.errorCode,'SITE_PROJECT_IMPORT_AUTH');
    } else await rejected(await f.submit(choices),400,'INVALID_INPUT');
    assert.equal((await f.db.pool.query('SELECT FROM issues WHERE project_id=$1',[f.target.id])).rowCount,0);
    assert.equal((await response<{revision:string}>(await f.request(f.admin,f.route+'/configuration-state'),200)).revision,f.revision);
  });
}

test('project archive rolls back a foreign-author batch when user management is revoked before commit',async t=>{
  const f = await peopleArchive(t,true);
  const {pool} = f.db;
  const gate = 912038;
  await pool.query(`
    CREATE FUNCTION transfer_test_pause_foreign_author() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.author_id=TG_ARGV[0]::uuid AND EXISTS (
        SELECT FROM issues WHERE id=NEW.issue_id AND project_id=TG_ARGV[1]::uuid
      ) THEN
        PERFORM set_config('lock_timeout','0',true);
        PERFORM pg_advisory_xact_lock(0,${gate});
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER transfer_test_pause_foreign_author BEFORE INSERT ON issue_comments FOR EACH ROW
      EXECUTE FUNCTION transfer_test_pause_foreign_author('${f.outsider.id}','${f.target.id}')`);

  const blocker = await pool.connect();
  const waitingWorker = async () => (await pool.query<{pid:number}>(`
    SELECT l.pid FROM pg_locks l JOIN pg_stat_activity a USING(pid)
    WHERE a.datname=current_database() AND l.locktype='advisory' AND l.classid=0 AND l.objid=$1 AND NOT l.granted`,[gate])).rows[0];
  try {
    await blocker.query('SELECT pg_advisory_lock(0,$1)',[gate]);
    const job = siteProjectImportJobSchema.parse(await response(
      await f.submit([{sourceId:f.member.id,choice:'existing',userId:f.outsider.id}]),202));
    const worker = await waitFor('foreign-author comment insert to reach the gate',10_000,waitingWorker,20);
    const paused = await projectImportStatus(f,f.target.id,job.id);
    assert.equal(paused.state,'running');
    assert.equal(paused.processed,1,'The issue batch must already be committed');

    // Take the same exclusive fence as the user-management API, before allowing the batch to finish.
    const {rows:[result]} = await blocker.query<{locked:boolean}>('SELECT pg_try_advisory_lock(740301) AS locked');
    assert.equal(result?.locked,true,'Revocation must be able to commit while the batch is inserting');
    await blocker.query('UPDATE users SET sysadmin=false WHERE id=$1',[f.admin.id]);
    assert.deepEqual(await waitingWorker(),worker,'The same uncommitted batch must still be waiting after revocation');
    await blocker.query('SELECT pg_advisory_unlock_all()');

    const stopped = await waitFor('rollback after revoking user management',30_000,async () => {
      const status = await projectImportStatus(f,f.target.id,job.id);
      return status.state==='failed' || status.state==='completed' ? status : undefined;
    });
    assert.equal(stopped.state,'failed');
    assert.equal(stopped.errorCode,'SITE_PROJECT_IMPORT_AUTH');
    assert.equal(stopped.processed,paused.processed,'The foreign-author batch must never advance the committed cursor');
    assert.equal((await pool.query('SELECT FROM issues WHERE project_id=$1',[f.target.id])).rowCount,0);
    assert.equal((await response<{revision:string}>(await f.request(f.admin,f.route+'/configuration-state'),200)).revision,f.revision);
  } finally {
    try { await blocker.query('SELECT pg_advisory_unlock_all()'); }
    finally { blocker.release(); }
  }
});
