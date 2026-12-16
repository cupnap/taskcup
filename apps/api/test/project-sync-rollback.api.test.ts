import assert from 'node:assert/strict';
import {test} from 'node:test';
import {passFixture,PassSource} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';

for (const stage of ['issues','peer_sync_bindings','peer_project_issue_versions','peer_project_snapshot_pages'] as const) {
  test('a database interruption while saving '+stage+' rolls back the page and resumes exactly once',async t=>{
    const f=await passFixture(t,new PassSource(2,2));
    await f.db.pool.query(`CREATE TABLE interrupt_project_writes(enabled boolean NOT NULL);
      INSERT INTO interrupt_project_writes VALUES(true);
      CREATE FUNCTION interrupt_project_page() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF (SELECT enabled FROM interrupt_project_writes) THEN RAISE EXCEPTION 'fixture storage interruption' USING ERRCODE='53100'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER reject_test_write BEFORE INSERT ON ${stage} FOR EACH ROW EXECUTE FUNCTION interrupt_project_page()`);
    await f.start();
    await until(async()=>{
      const pass=await f.passRow();
      return pass?.last_problem==='retry'&&!pass.lease?pass:undefined;
    },'the worker did not record the failed page',15_000);
    const pass=(await f.passRow())!;
    assert.equal(pass.checkpoint.page,null);
    assert.deepEqual(await f.rows(),[]);
    const id=(await f.status())!.projectId;
    const persisted=await f.db.pool.query('SELECT count(*)::int AS count FROM issues WHERE project_id=$1',[id]);
    assert.equal(persisted.rows[0].count,0);
    await f.db.pool.query('UPDATE interrupt_project_writes SET enabled=false');
    await f.wake();
    await f.phase('changes');
    assert.deepEqual((await f.rows()).map(row=>row.number),[1,2]);
    const events=await f.db.pool.query(`SELECT count(*)::int AS count FROM outbox_events WHERE type='peer-sync.project.batch'
      AND payload->>'projectId'=$1`,[id]);
    assert.equal(events.rows[0].count,1);
  });
}
