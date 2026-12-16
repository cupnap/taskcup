import assert from 'node:assert/strict';
import {test} from 'node:test';
import {passFixture,PassSource,sourceIssue} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';
import type {SourceCheckpoint,SourceIssueIdentity,SourceProject} from '../src/modules/peer-sync/project-source';
import type {SourceEnvironment} from '../src/modules/peer-sync/project-environment';

class RepeatedSource extends PassSource {
  histories=0;
  catalogues=0;
  async environment():Promise<SourceEnvironment> {this.catalogues++;return {};}
  async refreshEnvironmentOnEmptyDelta() {return undefined;}
  async history() {
    this.histories++;
    return {items:[],next:null};
  }
}

test('empty deltas and identical multi-page snapshots preserve business rows and service receipts',async t=>{
  const source=new RepeatedSource(3,2);
  const f=await passFixture(t,source);
  await f.start();
  await f.phase('changes');
  await until(async()=>Boolean((await f.passRow())?.remaining!>10)||undefined,'initial transfer did not settle');
  await f.db.pool.query(`CREATE TABLE project_sync_noop_probe(name text);
    CREATE FUNCTION project_sync_noop_probe() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN INSERT INTO project_sync_noop_probe VALUES(TG_TABLE_NAME); RETURN NULL; END $$`);
  for (const table of ['issues','issue_comments','issue_attachments','issue_links','issue_history','outbox_events',
    'peer_sync_items','peer_project_held_levels','peer_project_issue_access','peer_project_issue_retries',
    'peer_project_subtask_repairs','peer_project_links','peer_project_detail_pages','peer_project_detail_retries','peer_project_snapshot_members','peer_project_snapshot_pages','peer_project_history_reads',
    'peer_project_history_stage','peer_project_issue_versions','peer_sync_bindings','peer_project_reports','peer_project_environment_refs']) {
    const {rows:[row]}=await f.db.pool.query<{present:boolean}>('SELECT to_regclass($1) IS NOT NULL AS present',[table]);
    if (row?.present) await f.db.pool.query(`CREATE TRIGGER project_sync_noop_probe AFTER INSERT OR UPDATE OR DELETE
      ON ${table} FOR EACH ROW EXECUTE FUNCTION project_sync_noop_probe()`);
  }
  const changes=async()=>(await f.db.pool.query<{name:string}>('SELECT name FROM project_sync_noop_probe ORDER BY name')).rows.map(row=>row.name);
  const before=await f.rows(),history=source.histories,catalogues=source.catalogues;
  const settled=async(issues:number,deltas:number)=>until(async()=>{
    const pass=await f.passRow();
    return pass?.phase==='changes' && !pass.lease && pass.remaining>10 &&
      source.calls.filter(row=>row.operation==='issues').length>=issues &&
      source.calls.filter(row=>row.operation==='changes').length>=deltas || undefined;
  },'repeat check did not settle');
  const issueReads=source.calls.filter(row=>row.operation==='issues').length;
  const deltaReads=source.calls.filter(row=>row.operation==='changes').length;
  await f.wake();
  await settled(issueReads,deltaReads+1);
  assert.deepEqual(await changes(),[]);
  assert.equal(source.catalogues,catalogues);
  await f.db.pool.query('UPDATE peer_project_passes SET next_snapshot_at=now(),ready_at=now()');
  await settled(issueReads+2,deltaReads+2);
  const after=await changes();
  t.diagnostic(JSON.stringify({writes:after,historyBefore:history,historyAfter:source.histories}));
  assert.deepEqual(await f.rows(),before);
  assert.deepEqual(after,[]);
  assert.equal(source.histories,history);
  assert.equal(source.catalogues,catalogues+1);
});

test('a shorter snapshot confirms missing stable issue IDs before hiding them',async t=>{
  class ShortenedSource extends PassSource {
    missing=false;
    checked:string[]=[];
    override async issues(project:SourceProject,cursor:SourceCheckpoint) {
      const page=await super.issues(project,cursor);
      return this.missing?{...page,next:null,items:page.items.slice(0,2)}:page;
    }
    async readIssue(_project:SourceProject,issue:SourceIssueIdentity) {
      this.checked.push(issue.id);
      if (issue.id===sourceIssue(3).id) return {...issue,availability:'unavailable' as const};
      return sourceIssue(Number(issue.key.split('-')[1]));
    }
  }
  const source=new ShortenedSource(3,2);
  const f=await passFixture(t,source);
  await f.start();
  await f.idle();
  assert.equal((await f.rows()).length,3);
  assert.deepEqual(source.checked,[]);
  source.missing=true;
  await f.db.pool.query('UPDATE peer_project_passes SET next_snapshot_at=now(),ready_at=now()');
  await until(async()=>(await f.rows()).find(row=>row.number===3)?.state==='remote-unavailable'||undefined,
    'the missing issue was not rechecked');
  assert.deepEqual(source.checked,[sourceIssue(3).id]);
  const {rows:[result]}=await f.db.pool.query<{count:number}>('SELECT count(*)::int AS count FROM peer_project_snapshot_pages');
  assert.equal(result?.count,1);
});
