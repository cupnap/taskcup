import {test} from 'node:test';
import assert from 'node:assert/strict';
import {SourceFailure,type ProjectSource,type SourcePatch} from '../src/modules/peer-sync/project-source';
import {github,WritingSource} from './fixtures/source-writeback';
import {passFixture} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';

class DueSource extends WritingSource {
  override capabilities:ProjectSource['capabilities']={changes:'cursor',webhooks:false,writeBack:'source',writableFields:['title','description','dueDate']};
}

// Redmine answers a PUT with a plain 422 when one attribute fails validation, drops attributes its workflow keeps read-only
// and still answers 204 (the provider then reports write-denied).
// Event 1: one Taskcup edit of the description and the due date meets a plain 422; the pass writes field by field and the
// description lands in the source. Event 2: the due date alone is then denied. The landed description must stay
// acknowledged: the source copy of it is not a source edit, so it neither raises a conflict nor replaces the Taskcup text.
test('a description written field by field stays acknowledged when the next field is denied',async t=>{
  const source=new DueSource(1);
  source.failWrite=(_id:string,patch:SourcePatch)=>{
    if (patch.description && patch.dueDate!==undefined) return new SourceFailure('invalid-response',undefined,'http-422');
    if (patch.dueDate!==undefined) return new SourceFailure('write-denied');
    return undefined;
  };
  const f=await passFixture(t,source,github);
  await f.start();
  await f.idle();
  assert.equal((await f.control('enable-writeback')).pass?.direction,'both');
  const {descriptionVersion}=await (await f.request(f.admin,'/issues/SHOP-1')).json() as {descriptionVersion:number};
  const res=await f.request(f.admin,'/issues/SHOP-1','PATCH',{description:'Сверить **накладные** до отгрузки',descriptionVersion,dueDate:'2026-12-31'});
  assert.equal(res.status,200,await res.text());
  await until(()=>source.patches.find(p=>p.description)&&source.writes>=3||undefined,'the description was not written on its own',30_000);
  // The source now shows the written description; its next delta delivers the issue.
  source.changeItems=[source.issue(1)];
  await f.wake();
  const conflicts=async()=>(await f.db.pool.query<{field:string;winner:string}>(`SELECT h.old_value#>>'{}' AS field,h.new_value#>>'{}' AS winner
    FROM issue_history h JOIN issues i ON i.id=h.issue_id WHERE i.project_id=$1 AND h.field='peerSync.conflict'`,[(await f.status())!.projectId])).rows;
  const found=await until(async()=>(await conflicts()).length?await conflicts():undefined,'no conflict',20_000).catch(()=>[]);
  const {rows:[row]}=await f.db.pool.query<{description:string;baseline:unknown}>(`SELECT i.description,b.baseline FROM issues i
    JOIN peer_sync_bindings b ON b.issue_id=i.id JOIN peer_project_passes p ON p.site_id=b.site_id WHERE p.source_site_id=$1 AND i.number=1`,[f.site.id]);
  t.diagnostic('writes='+String(source.writes)+' patches='+JSON.stringify(source.patches)+' row='+JSON.stringify(row));
  assert.deepEqual(found,[],'the landed description came back as a source edit: '+JSON.stringify({conflicts:found,description:row?.description}));
});

// Redmine applies the attributes of one PUT it accepts and drops those its workflow keeps read-only, still answering 204;
// the provider then reports write-denied. The description of the same request landed: it must stay acknowledged.
test('a description a refused request still applied stays acknowledged',async t=>{
  class PartialSource extends DueSource {
    override async writeBack(project:Parameters<WritingSource['writeBack']>[0],issue:Parameters<WritingSource['writeBack']>[1],patch:SourcePatch) {
      if (patch.dueDate===undefined) return super.writeBack(project,issue,patch);
      const {dueDate:_dropped,...applied}=patch;
      if (Object.keys(applied).length) await super.writeBack(project,issue,applied);
      throw new SourceFailure('write-denied');
    }
  }
  const source=new PartialSource(1);
  const f=await passFixture(t,source,github);
  await f.start();
  await f.idle();
  assert.equal((await f.control('enable-writeback')).pass?.direction,'both');
  const {descriptionVersion}=await (await f.request(f.admin,'/issues/SHOP-1')).json() as {descriptionVersion:number};
  const res=await f.request(f.admin,'/issues/SHOP-1','PATCH',{description:'Сверить **накладные** до отгрузки',descriptionVersion,dueDate:'2026-12-31'});
  assert.equal(res.status,200,await res.text());
  await until(()=>source.patches.find(p=>p.description)||undefined,'the description was not written',30_000);
  await until(async()=>(await f.db.pool.query(`SELECT FROM peer_project_reports r JOIN peer_project_passes p ON p.site_id=r.site_id
    WHERE p.source_site_id=$1 AND r.reason='write-denied'`,[f.site.id])).rowCount||undefined,'the denied due date was not reported',20_000);
  source.changeItems=[source.issue(1)];
  await f.wake();
  const conflicts=async()=>(await f.db.pool.query<{field:string;winner:string}>(`SELECT h.old_value#>>'{}' AS field,h.new_value#>>'{}' AS winner
    FROM issue_history h JOIN issues i ON i.id=h.issue_id WHERE i.project_id=$1 AND h.field='peerSync.conflict'`,[(await f.status())!.projectId])).rows;
  const found=await until(async()=>(await conflicts()).length?await conflicts():undefined,'no conflict',20_000).catch(()=>[]);
  const {rows:[row]}=await f.db.pool.query<{description:string}>('SELECT description FROM issues WHERE project_id=$1 AND number=1',
    [(await f.status())!.projectId]);
  t.diagnostic('writes='+String(source.writes)+' patches='+JSON.stringify(source.patches)+' row='+JSON.stringify(row));
  assert.deepEqual(found,[],'the applied description came back as a source edit: '+JSON.stringify({conflicts:found,description:row?.description}));
});
