import assert from 'node:assert/strict';
import {test} from 'node:test';
import {SourceFailure,type SourceIssueIdentity,type SourcePatch,type SourceProject} from '../src/modules/peer-sync/project-source';
import {github,twoWay,WritingSource} from './fixtures/source-writeback';
import {passFixture} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';
import {response} from './issues-fixture';

const settings={enabled:false,actorId:null,syncComments:true,syncAttachments:true,syncWorklogs:true,statuses:[],credential:github.credential};

async function binding(f:Awaited<ReturnType<typeof passFixture>>) {
  const {rows:[row]}=await f.db.pool.query<{failures:number;parked:boolean;title:string}>(`SELECT b.sync_failures AS failures,
    b.sync_ready_at='infinity' AS parked,i.title FROM peer_sync_bindings b JOIN issues i ON i.id=b.issue_id
    JOIN peer_project_passes p ON p.site_id=b.site_id WHERE p.source_site_id=$1 AND i.number=1`,[f.site.id]);
  return row!;
}

const reports=async(f:Awaited<ReturnType<typeof passFixture>>)=>(await f.db.pool.query<{reason:string}>(`SELECT r.reason FROM peer_project_reports r
  JOIN peer_project_passes p ON p.site_id=r.site_id WHERE p.source_site_id=$1 AND r.remote_id='30001' ORDER BY r.reason`,[f.site.id])).rows.map(row=>row.reason);

// An administrator saves the source settings (a rotated token) while the worker writes a Taskcup edit: the source took the
// write, and only the commit after it meets the new settings. That is not a failed write: no failure counts and no pause.
test('saving the source settings while a Taskcup edit is written does not count as a failed write',async t=>{
  let save:(()=>Promise<void>)|undefined;
  class SavingSource extends WritingSource {
    override async writeBack(project:SourceProject,issue:SourceIssueIdentity,patch:SourcePatch) {
      await super.writeBack(project,issue,patch);
      const pending=save;
      save=undefined;
      await pending?.();
    }
  }
  const source=new SavingSource(1);
  const f=await passFixture(t,source,github);
  await f.start();
  await f.idle();
  assert.equal((await f.control('enable-writeback')).pass?.direction,'both');
  const sync='/projects/'+f.main.id+'/peer-sites/'+f.site.id+'/sync';
  save=async()=>{
    const {rows:[config]}=await f.db.pool.query<{version:number}>('SELECT version FROM peer_sync_configurations WHERE site_id=$1',[f.site.id]);
    await response(await f.request(f.admin,sync,'PUT',{...settings,version:config!.version}),200);
  };
  const res=await f.request(f.admin,'/issues/SHOP-1','PATCH',{title:'Поставка 1 — сверено'});
  assert.equal(res.status,200,await res.text());
  await until(()=>source.writes>=1||undefined,'the edit was not written',20_000);
  const settled=await until(async()=>{
    const row=await binding(f);
    return row.parked?row:undefined;
  },'the written edit must settle',20_000).catch(()=>undefined);
  const row=await binding(f);
  t.diagnostic('writes='+String(source.writes)+' binding='+JSON.stringify(row)+' reports='+JSON.stringify(await reports(f)));
  assert.ok(settled && row.failures===0,'a settings save during the write counted as a failed write: '+JSON.stringify(row));
});

// The source refused writes for a while (a report names the issue), then takes the next one. The same Taskcup edit also
// changed labels, which the source cannot receive, so the issue stays protected. The failure report no longer holds.
test('a write that lands clears the earlier failure report while a field the source cannot receive stays protected',async t=>{
  const source=new WritingSource(1);
  let down=true;
  source.failWrite=()=>down?new SourceFailure('retry'):undefined;
  const f=await passFixture(t,source,github);
  await f.start();
  await f.idle();
  assert.equal((await f.control('enable-writeback')).pass?.direction,'both');
  const res=await f.request(f.admin,'/issues/SHOP-1','PATCH',{title:'Поставка 1 — сверено',labels:['склад']});
  assert.equal(res.status,200,await res.text());
  await until(async()=>{
    if ((await reports(f)).includes('writeback-failed')) return true;
    // Skip the growing pauses between attempts; the attempts themselves are real.
    await f.db.pool.query(`UPDATE peer_sync_bindings b SET sync_ready_at=clock_timestamp() FROM peer_project_passes p
      WHERE p.site_id=b.site_id AND p.source_site_id=$1 AND b.sync_ready_at<>'infinity'`,[f.site.id]);
    await f.wake();
    return undefined;
  },'the failing writes were not reported',30_000);
  down=false;
  await f.db.pool.query(`UPDATE peer_sync_bindings b SET sync_ready_at=clock_timestamp() FROM peer_project_passes p
    WHERE p.site_id=b.site_id AND p.source_site_id=$1`,[f.site.id]);
  await f.wake();
  await until(()=>source.patches.some(patch=>patch.title==='Поставка 1 — сверено')||undefined,'the edit was not written',20_000);
  await until(async()=>(await binding(f)).parked||undefined,'the written edit must settle',20_000);
  const left=await reports(f);
  t.diagnostic('patches='+JSON.stringify(source.patches)+' reports='+JSON.stringify(left));
  assert.ok(left.includes('conflict'),'the labels the source cannot receive keep the issue protected: '+JSON.stringify(left));
  assert.ok(!left.includes('writeback-failed'),'the failure report outlived a write that landed: '+JSON.stringify(left));
});

// The turn first parks restricted issues, then picks one to write, reads its source copy and sends the edit.
for (const moment of ['before the issue is picked','while its source copy is read'] as const) {
  test('an issue restricted '+moment+' does not reach the source',async t=>{
    const f=await twoWay(t);
    const {rows:[issue]}=await f.db.pool.query<{id:string;project:string}>(`SELECT i.id,i.project_id AS project FROM issues i
      JOIN peer_sync_bindings b ON b.issue_id=i.id JOIN peer_project_passes p ON p.site_id=b.site_id WHERE p.source_site_id=$1`,[f.site.id]);
    const {rows:[level]}=await f.db.pool.query<{id:string}>(
      "INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Закрытая приёмка',ARRAY['role:admin']) RETURNING id",[issue!.project]);
    let restricted=false;
    const restrict=async()=>{
      if (restricted) return;
      restricted=true;
      await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1',[issue!.id,level!.id]);
    };
    if (moment==='before the issue is picked') {
      const query=f.db.pool.query.bind(f.db.pool) as (...args:unknown[])=>Promise<unknown>;
      t.mock.method(f.db.pool,'query',async(...args:unknown[])=>{
        if (typeof args[0]==='string' && args[0].includes('b.sync_revision::text AS revision,b.baseline') && await edited()) await restrict();
        return query(...args);
      });
    } else {
      const read=f.source.readIssue.bind(f.source);
      f.source.readIssue=async(project,issue)=>{
        if (await edited()) await restrict();
        return read(project,issue);
      };
    }
    const edited=async()=>(await f.issueRow()).title==='Вскрыта пломба на поставке';
    await f.patch('/issues/SHOP-1',{title:'Вскрыта пломба на поставке'});
    await until(async()=>restricted && (await f.issueRow()).parked||undefined,'the restricted issue was not set aside',20_000);
    assert.deepEqual(f.source.patches,[],'nothing is written after the restriction');
    assert.equal((await f.issueRow()).title,'Вскрыта пломба на поставке');
  });
}
