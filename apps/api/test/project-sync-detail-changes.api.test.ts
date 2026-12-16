import assert from 'node:assert/strict';
import {test} from 'node:test';
import {created,passFixture,PassSource,sourceIssue} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';

test('a remote comment edit updates the paired comment and a later role restriction withdraws its body',async t=>{
  const source=new PassSource(1);
  source.withDetails=true;
  const comment={kind:'comment' as const,id:'source-comment',author:{id:'former',active:false,name:'Shipping clerk'},
    created,updated:created,restricted:false,body:{text:'Согласовать упаковку',warnings:[]}};
  source.detailsByKind.comment=[comment];
  const f=await passFixture(t,source);
  await f.start();
  async function check(body:string) {
    return until(async()=>{
      const {rows:[row]}=await f.db.pool.query<{id:string}>(`SELECT id FROM issue_comments WHERE body=$1 AND visibility_kind='public'`,[body]);
      return row?.id;
    },'the paired comment did not reach the expected revision',12000);
  }
  const id=await check(comment.body.text);
  const updated='2024-01-03T08:13:00.000Z';
  source.detailsByKind.comment=[{...comment,updated,body:{text:'Упаковка согласована',warnings:[]}}];
  source.changeItems=[{...sourceIssue(1),comments:1,updated}];
  await f.wake();
  assert.equal(await check('Упаковка согласована'),id);
  source.detailsByKind.comment=[{...comment,updated:'2024-02-01T10:00:00Z',restricted:true}];
  source.changeItems=[{...sourceIssue(1),comments:1,updated:'2024-02-01T10:00:00Z'}];
  await f.wake();
  await until(async()=>!(await f.db.pool.query("SELECT FROM issue_comments WHERE id=$1 AND visibility_kind='public' AND body=$2",[id,'Упаковка согласована'])).rowCount||undefined,
    'the withdrawn public text must disappear',12000);
});

test('a formerly visible source comment omitted from the complete listing is withdrawn from Taskcup',async t=>{
  const source=new PassSource(1);
  source.withDetails=true;
  const comment={kind:'comment' as const,id:'source-comment',author:null,created,updated:created,restricted:false,
    body:{text:'Запись склада',warnings:[]}};
  source.detailsByKind.comment=[comment];
  const f=await passFixture(t,source);
  await f.start();
  const id=await until(async()=>{
    const result=await f.db.pool.query('SELECT id FROM issue_comments WHERE body=$1',[comment.body.text]);
    return result.rows[0]?.id;
  },'the source comment was not copied',12000);
  const edit=await f.request(f.admin,'/issues/'+sourceIssue(1).key,'PATCH',{title:'Сохранить локальную правку'});
  assert.equal(edit.status,200);
  source.detailsByKind.comment=[];
  source.changeItems=[{...sourceIssue(1),comments:0,updated:'2024-01-03T08:13:00Z'}];
  await f.wake();
  await until(async()=>!(await f.db.pool.query("SELECT FROM issue_comments WHERE id=$1 AND visibility_kind='public' AND body=$2",[id,comment.body.text])).rowCount||undefined,
    'the copy of a source comment no longer readable must be withdrawn',10000);
});
