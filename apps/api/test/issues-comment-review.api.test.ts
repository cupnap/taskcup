import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {CommentEventAccess,Issue,IssueActivityItem,IssueComment,IssueOptions,Page} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';
import {until} from './fixtures/webhooks';
import {mailReplyAudience} from '../src/modules/mail/comment-access';

test('moved internal comments follow destination roles in reads, history and TQL',async t=>{
  const f=await issueFixture(t);
  const depot=await f.project('DEPOT');
  const depotAdmin=await f.user('Ирина Склад');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'admin'),($1,$3,'viewer')",[depot.id,depotAdmin.id,f.member.id]);
  const options=await response<IssueOptions>(await f.request(f.admin,'/projects/'+depot.id+'/issue-options'),200);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Перенос с заметкой'}),201);
  const comments='/issues/'+issue.key+'/comments';
  const note=await response<IssueComment>(await f.request(f.member,comments,'POST',{body:'Внутренняя ставка подрядчика',visibility:{type:'internal'}}),201);
  await response(await f.request(f.member,comments+'/'+note.id,'PATCH',{body:'Внутренняя ставка подрядчика на декабрь',version:note.version}),200);
  const moved=await response<Issue>(await f.request(f.admin,'/issues/'+issue.key+'/move','POST',{
    projectId:depot.id,typeId:options.types.find(type=>type.isDefault)!.id,
  }),200);
  const path='/issues/'+moved.key;
  await response(await f.request(f.member,path+'/comments/'+note.id),404);
  await response(await f.request(depotAdmin,path+'/comments/'+note.id),200);
  const query='/query/search?'+new URLSearchParams({q:'project = DEPOT AND comment ~ "подрядчика" ORDER BY rank'});
  for (const [person,canRead] of [[f.member,false],[depotAdmin,true]] as const) {
    const page=await response<Page<IssueComment>>(await f.request(person,path+'/comments'),200);
    assert.equal(page.items.some(item=>item.id===note.id),canRead);
    const history=await response<Page<{field:string}>>(await f.request(person,path+'/history'),200);
    assert.equal(history.items.some(item=>item.field==='commentBody.'+note.id),canRead);
    const search=await response<{count:number}>(await f.request(person,query),200);
    assert.equal(search.count,Number(canRead));
    const all=await response<Page<IssueActivityItem>>(await f.request(person,path+'/activity?limit=50'),200);
    const ids:string[]=[];
    let cursor:string|null=null;
    do {
      const params=new URLSearchParams({limit:'1'});
      if (cursor) params.set('cursor',cursor);
      const single:Page<IssueActivityItem>=await response(await f.request(person,path+'/activity?'+params),200);
      ids.push(...single.items.map(item=>item.id));
      cursor=single.nextCursor;
      assert.ok(ids.length<=all.items.length);
    } while (cursor);
    assert.deepEqual(ids,all.items.map(item=>item.id));
  }

  await response(await f.request(depotAdmin,path+'/comments/'+note.id,'PATCH',{
    body:'Внутренняя ставка подрядчика на январь',version:2,
  }),200);
  const {rows:[event]}=await f.db.pool.query<{access:CommentEventAccess}>(`
    SELECT payload->'commentAccess' AS access FROM outbox_events WHERE type='issue.comment.edited'
      AND payload->>'commentId'=$1 AND payload->>'projectId'=$2`,[note.id,depot.id]);
  assert.equal(event?.access.projectId,depot.id);
  const sent=async (commentAccess:CommentEventAccess) => (await f.db.pool.query<{id:string}>(`
    INSERT INTO mail_delivery(issue_id,user_id,state,items)
    VALUES($1,$2,'sent',$3::jsonb) RETURNING id`,[issue.id,depotAdmin.id,JSON.stringify([{commentId:note.id,commentAccess}])])).rows[0]!.id;
  const legacy=await sent({...event!.access,projectId:f.main.id});
  const current=await sent(event!.access);
  assert.equal(await mailReplyAudience(f.db.pool,[legacy],issue.id,depotAdmin.id),null);
  assert.equal(await mailReplyAudience(f.db.pool,[current],issue.id,f.member.id),null);
  assert.deepEqual(await mailReplyAudience(f.db.pool,[current],issue.id,depotAdmin.id),{visibility:{type:'internal'}});
});

test('comment reaction caps are serialized, idempotent and count distinct emoji',async t=>{
  const f=await issueFixture(t);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Согласовать поставку'}),201);
  const comments='/issues/'+issue.key+'/comments';
  const note=await response<IssueComment>(await f.request(f.member,comments,'POST',{body:'Согласовано'}),201);
  const validEmoji=new RegExp('^\\p{RGI_Emoji}$','v');
  const emoji=Array.from({length:120},(_,i)=>String.fromCodePoint(0x1f600+i)).filter(e=>validEmoji.test(e));
  const reaction=(actor:typeof f.viewer,i:number,method='PUT')=>f.request(actor,comments+'/'+note.id+'/reactions/'+encodeURIComponent(emoji[i]!),method);
  for (let i=0;i<19;i++) await response(await reaction(f.viewer,i),200);
  const perPerson=await Promise.all([reaction(f.viewer,19),reaction(f.viewer,20)]);
  assert.deepEqual(perPerson.map(res=>res.status).sort(),[200,409]);
  const rejected=perPerson[0]!.status===409?19:20;
  await response(await reaction(f.viewer,0),200);
  await response(await reaction(f.viewer,0,'DELETE'),200);
  await response(await reaction(f.viewer,rejected),200);
  for (let i=21;i<41;i++) await response(await reaction(f.member,i),200);
  for (let i=41;i<50;i++) await response(await reaction(f.admin,i),200);
  const perComment=await Promise.all([reaction(f.admin,50),reaction(f.admin,51)]);
  assert.deepEqual(perComment.map(res=>res.status).sort(),[200,409]);
  const allowed=await response<IssueComment>(await reaction(f.admin,1),200);
  assert.equal(allowed.reactions.length,50);
  const events=await f.db.pool.query("SELECT 1 FROM outbox_events WHERE type='comment.reaction.changed' AND payload->>'commentId'=$1",[note.id]);
  assert.equal(events.rowCount,53);
});

test('deleting a comment audience group gives access to current project administrators',async t=>{
  const f=await issueFixture(t);
  const directoryAdmin=await f.user('Администратор каталога');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[directoryAdmin.id]);
  const group=await response<{id:string}>(await f.request(directoryAdmin,'/permissions/directory/groups','POST',{name:'Координаторы склада'}),201);
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)',[group.id,f.member.id]);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Закрытый осмотр'}),201);
  const comments='/issues/'+issue.key+'/comments';
  const note=await response<IssueComment>(await f.request(f.member,comments,'POST',{
    body:'Подрядчик перенёс осмотр ангара',visibility:{type:'group',id:group.id},
  }),201);
  const url=comments+'/'+note.id;
  await response(await f.request(f.member,url),200);
  await response(await f.request(f.admin,url),404);
  const removed=await f.request(directoryAdmin,'/permissions/directory/groups/'+group.id,'DELETE');
  assert.equal(removed.status,204,await removed.text());
  await response(await f.request(f.member,url),404);
  await response(await f.request(f.viewer,url),404);
  const recovered=await response<IssueComment>(await f.request(f.admin,url),200);
  assert.deepEqual(recovered.visibility,{type:'role',id:'admin'});
  const query='/query/search?'+new URLSearchParams({q:'comment ~ "подрядчик"'});
  for (const [person,count] of [[f.viewer,0],[f.admin,1]] as const)
    assert.equal((await response<{count:number}>(await f.request(person,query),200)).count,count);
});

test('automation replies inherit a restricted trigger',async t=>{
  const f=await issueFixture(t);
  const path='/projects/'+f.main.id+'/automation';
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Сверить расходы'}),201);
  const comments='/issues/'+issue.key+'/comments';
  const input={name:'Подтверждение',trigger:{kind:'events',events:['issue.commented']},
    steps:[{kind:'comment',body:'Получено: {{comment.body}}'}]};
  await response(await f.request(f.admin,path+'/rules','POST',input),201);
  await response(await f.request(f.member,comments,'POST',{body:'Новая ставка подрядчика',visibility:{type:'internal'}}),201);
  const derived=await until(async()=> (await f.db.pool.query<{id:string}>(
    "SELECT id FROM issue_comments WHERE issue_id=$1 AND body='Получено: Новая ставка подрядчика'",[issue.id])).rows[0],'automation created the inherited reply');
  await response(await f.request(f.viewer,comments+'/'+derived.id),404);
  assert.deepEqual((await response<IssueComment>(await f.request(f.member,comments+'/'+derived.id),200)).visibility,{type:'internal'});
});
