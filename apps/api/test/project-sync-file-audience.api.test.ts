import assert from 'node:assert/strict';
import {test} from 'node:test';
import {created,passFixture,PassSource} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';

test('comment withdrawal holds exactly its attachment receipts until fresh proof or a recorded decision',async t=>{
  const source=new PassSource(1);
  source.withDetails=true;
  const comment={kind:'comment' as const,id:'note',author:null,created,updated:created,restricted:false,body:{text:'Сверка',warnings:[]}};
  const file={kind:'attachment' as const,id:'file',name:'scan.txt',mediaType:'text/plain',size:3,created,updated:created,author:null};
  source.detailsByKind.comment=[comment];
  source.detailsByKind.attachment=['proof','approval','unrelated'].map(id=>({...file,id,name:id+'.txt',
    publicCommentIds:id==='unrelated'?[]:[comment.id]}));
  const f=await passFixture(t,source);
  await f.start();
  await f.idle();
  const attachments=async()=>(await f.db.pool.query<{remote_id:string;issue_id:string|null;local_id:string}>(`
    SELECT r.remote_id,a.issue_id,a.id AS local_id FROM peer_sync_items r JOIN issue_attachments a ON a.id=r.local_id
    WHERE r.kind='attachment' ORDER BY r.remote_id`)).rows;
  const original=await attachments();
  assert.equal(original.length,3);
  const issue=original[0]!.issue_id;
  assert.ok(issue);
  source.detailsByKind.comment=[];
  source.detailsByKind.attachment=source.detailsByKind.attachment.map(f=>({...f,publicCommentIds:[]}));
  await f.db.pool.query("UPDATE peer_project_passes SET next_audience_at=statement_timestamp()");
  await f.wake();
  await until(async()=>(await f.db.pool.query("SELECT FROM peer_sync_items WHERE kind='comment'")).rowCount===0||undefined,'audience not checked');
  await f.idle();
  assert.deepEqual((await attachments()).map(f=>f.issue_id),[null,null,issue]);
  const decision=await f.request(f.admin,'/issues/SHOP-1/project-source-access/open-attachment','POST',{remoteId:'approval'});
  assert.equal(decision.status,200);
  source.detailsByKind.attachment=source.detailsByKind.attachment.map(f=>({...f,publicCommentIds:f.id==='proof'?['another-public-note']:[]}));
  await f.db.pool.query(`INSERT INTO peer_project_detail_pages(site_id,binding_id,kind)
    SELECT site_id,id,'attachment' FROM peer_sync_bindings ON CONFLICT DO NOTHING`);
  await f.wake();
  await until(async()=>(await attachments()).every(f=>f.issue_id===issue)||undefined,'held copies were not restored');
  assert.deepEqual(await attachments(),original);
});

test('file ownership survives an unimportable comment and a later inventory without audience proof',async t=>{
  const source=new PassSource(1);
  source.withDetails=true;
  const file={kind:'attachment' as const,id:'file',name:'scan.txt',mediaType:'text/plain',size:3,created,updated:created,author:null};
  source.detailsByKind.attachment=[{...file,publicCommentIds:['source-document']}];
  const f=await passFixture(t,source);
  await f.start();
  await f.idle();
  const attached=async()=>(await f.db.pool.query("SELECT FROM issue_attachments WHERE name=$1 AND issue_id IS NOT NULL",[file.name])).rowCount;
  assert.equal(await attached(),1);
  source.detailsByKind.attachment=[{...file,publicCommentIds:[]}];
  await f.db.pool.query(`INSERT INTO peer_project_detail_pages(site_id,binding_id,kind)
    SELECT site_id,id,'attachment' FROM peer_sync_bindings ON CONFLICT DO NOTHING`);
  await f.wake();
  await f.idle();
  assert.equal(await attached(),0);
});
