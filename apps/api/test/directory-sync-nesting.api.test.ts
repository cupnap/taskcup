import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {issueFixture,response} from './issues-fixture';

test('nested groups grant live project access across a diamond, preserve direct membership and reject cycles',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const ids=await Promise.all(['Разработка','Москва','Дежурные','Поддержка'].map(async name=>
    (await response<{id:string}>(await f.request(f.admin,'/permissions/directory/groups','POST',{name}),201)).id));
  const [root,left,right,leaf]=ids as [string,string,string,string];
  const path=(parent:string,child:string)=>'/directory-sync/groups/'+parent+'/children/'+child;
  const edge=(parent:string,child:string,method='PUT')=>f.request(f.admin,path(parent,child),method);
  await response(await f.request(f.admin,'/permissions/directory/groups/'+leaf+'/members/'+f.outsider.id,'PUT'),204);
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/permissions/assignments','POST',{
    kind:'group',roleId:'viewer',subjectId:root}),201);
  assert.equal((await f.request(f.outsider,f.list)).status,404);
  await response(await edge(root,left),204);
  await response(await edge(root,right),204);
  await response(await edge(left,leaf),204);
  await response(await edge(right,leaf),204);
  assert.equal((await f.request(f.outsider,f.list)).status,200);
  await response(await f.request(f.admin,'/permissions/directory/groups/'+leaf+'/members/'+f.member.id,'PUT'),204);
  await response(await f.request(f.admin,f.list,'POST',{title:'Разобрать унаследованный доступ',assigneeId:f.member.id}),201);
  const query = new URLSearchParams({q:'assignee IN membersOf("Разработка")'});
  const visible = await response<{items:{title:string}[]}>(await f.request(f.outsider,'/query/search?'+query),200);
  assert.deepEqual(visible.items.map(issue=>issue.title),['Разобрать унаследованный доступ']);
  await response(await edge(leaf,root),409);
  await response(await f.request(f.member,path(leaf,left),'PUT'),403);
  await response(await edge(root,randomUUID()),404);
  await response(await edge(root,'мусор'),400);
  await response(await edge(left,leaf,'DELETE'),204);
  assert.equal((await f.request(f.outsider,f.list)).status,200);
  await response(await edge(root,right,'DELETE'),204);
  assert.equal((await f.request(f.outsider,f.list)).status,404);
  const direct=await f.db.pool.query('SELECT FROM permission_group_members WHERE group_id=$1 AND user_id=$2',[leaf,f.outsider.id]);
  assert.equal(direct.rowCount,1);
});
