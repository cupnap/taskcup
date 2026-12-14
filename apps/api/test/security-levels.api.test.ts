import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {io} from 'socket.io-client';
import type {DeliveredEvent, Issue, IssueHistory, IssueOptions, Page} from '@taskcup/shared';
import {defaultIssueVisibility, registerIssueVisibility} from '../src/modules/issues';
import {allowViewerAssignment, issueFixture, rejected, response} from './issues-fixture';

type Level = {id: string; name: string; principals: string[]};
const empty = {items: [], nextCursor: null};

test('level administrators can maintain project levels and issue readers see only their current level', async t => {
  const f = await issueFixture(t);
  const route = '/projects/' + f.main.id + '/permission-levels';
  const body = {name:'Руководители направления', principals:['role:admin', 'user:' + f.viewer.id]};
  await rejected(await f.request(f.member, route,'POST',body), 403,'FORBIDDEN');
  await rejected(await f.request(f.outsider, route),404,'NOT_FOUND');
  const level = await response<Level>(await f.request(f.admin,route,'POST',body),201);
  assert.deepEqual(level,{...body,id:level.id});
  await rejected(await f.request(f.admin,route,'POST',body),409,'CONFLICT');
  for (const invalid of [{...body,name:' '},{...body,name:'Д'.repeat(121)}, {...body,principals:['author']}])
    await rejected(await f.request(f.admin,route,'POST',invalid),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,route,'POST',{...body,principals:['group:'+randomUUID()]}),404,'NOT_FOUND');
  await rejected(await f.request(f.admin,route + '?limit=строка'),400,'INVALID_INPUT');
  const renamed = await response<Level>(await f.request(f.admin,route+'/'+level.id,'PATCH',{name:'Юридический отдел'}),200);
  assert.equal(renamed.name,'Юридический отдел');
  assert.deepEqual(await response(await f.request(f.admin,route),200),{items:[renamed],nextCursor:null});
  for (const verb of ['PATCH','DELETE']) {
    const payload = verb === 'PATCH' ? {name:'Проверка финансирования'} : undefined;
    await rejected(await f.request(f.admin,route+'/ошибка',verb,payload),400,'INVALID_INPUT');
    await rejected(await f.request(f.admin,route+'/'+randomUUID(),verb,payload),404,'NOT_FOUND');
  }

  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Расчёт отпускных за сентябрь'}),201);
  const assignment = '/issues/' + issue.key + '/security';
  await rejected(await f.request(f.member,assignment,'PUT',{levelId:level.id}),403,'FORBIDDEN');
  await rejected(await f.request(f.admin,assignment,'PUT',{levelId:'неопределён'}),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,assignment,'PUT',{levelId:randomUUID()}),404,'NOT_FOUND');
  const other = await f.project('OTHER');
  const otherLevel = await response<Level>(await f.request(f.admin,'/projects/'+other.id+'/permission-levels','POST',body),201);
  await rejected(await f.request(f.admin,assignment,'PUT',{levelId:otherLevel.id}),404,'NOT_FOUND');
  await response(await f.request(f.admin,assignment,'PUT',{levelId:level.id}),204);
  const summary = {id:level.id,name:renamed.name};
  assert.deepEqual(await response(await f.request(f.viewer,assignment),200),{levelId:level.id,level:summary,levels:[]});
  assert.deepEqual(await response(await f.request(f.admin,assignment),200),{levelId:level.id,level:summary,levels:[summary]});
  await rejected(await f.request(f.member,assignment),404,'NOT_FOUND');
  await rejected(await f.request(f.admin,route+'/'+level.id,'DELETE'),409,'CONFLICT');
  await response(await f.request(f.admin,assignment,'PUT',{levelId:null}),204);
  await response(await f.request(f.admin,route+'/'+level.id,'DELETE'),204);
  assert.deepEqual(await response(await f.request(f.admin,route),200),empty);
});

test('a viewer with an open issue receives a project-only invalidation after its level changes', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'График начисления премии'}),201);
  const level = await response<Level>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',
    {name:'Финансовый отдел',principals:['role:admin']}),201);
  const path = '/issues/' + issue.key;
  const client = io(new URL(f.base).origin,{autoConnect:false,transports:['websocket'],reconnection:false,
    extraHeaders:{cookie:f.viewer.cookie,origin:'http://taskcup.test'}});
  t.after(()=>{client.disconnect();});
  await new Promise<void>((resolve,reject)=>{client.once('connect',resolve);client.once('connect_error',reject);client.connect();});
  assert.deepEqual(await client.timeout(2000).emitWithAck('project.subscribe',{projectId:f.main.id}),{ok:true});
  assert.equal((await response<Issue>(await f.request(f.viewer,path),200)).id,issue.id);
  const events: DeliveredEvent[] = [];
  function next(type: DeliveredEvent['type']) {
    return new Promise<DeliveredEvent>((resolve,reject)=>{
      const timer = setTimeout(()=>reject(Error('Missing socket notification '+type)),4000);
      const receive = (event: DeliveredEvent)=>{
        if (event.type!==type) return;
        clearTimeout(timer);
        client.off('project.event',receive);
        resolve(event);
      };
      client.on('project.event',receive);
    });
  }
  client.on('project.event',(event:DeliveredEvent)=>events.push(event));
  const change = next('permissions.changed');
  await response(await f.request(f.admin,path+'/security','PUT',{levelId:level.id}),204);
  assert.deepEqual((await change).payload,{projectId:f.main.id});
  await rejected(await f.request(f.viewer,path),404,'NOT_FOUND');
  events.length=0;
  await response(await f.request(f.admin,path,'PATCH',{title:'Уточнённый график начисления'}),200);
  const barrier = next('issue.created');
  await response(await f.request(f.admin,f.list,'POST',{title:'Публичная задача после изменения закрытой'}),201);
  await barrier;
  assert.ok(!events.some(event=>'issueId' in event.payload && event.payload.issueId===issue.id));
});

for (const mode of ['security level','replacement visibility policy']) {
  test(mode+' filters children, subtasks, links, parents and referring history before pagination', async t => {
    const f = await issueFixture(t);
    const opts = await response<IssueOptions>(await f.request(f.admin,f.options),200);
    const create = async (title:string, extra:object={})=>response<Issue>(await f.request(f.admin,f.list,'POST',{title,...extra}),201);
    const parent = await create('Ведомость поставок');
    const epic = await create('Служебная переписка',{typeId:opts.types.find(v=>v.epic)!.id});
    const child = await create('Внутреннее согласование',{parentId:parent.id,typeId:opts.types.find(v=>v.subtask)!.id});
    const related = await create('Специальный договор');
    const path = '/issues/' + parent.key;
    await response(await f.request(f.admin,path,'PATCH',{parentId:epic.id}),200);
    await response(await f.request(f.admin,path+'/links','POST',{type:'blocks',targetKey:related.key}),201);
    const hidden = [epic.id,child.id,related.id];
    if (mode==='security level') {
      const level = await response<Level>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',
        {name:'Внутренние документы',principals:['role:admin']}),201);
      // Exercise read-side filtering of independent levels in pre-inheritance data.
      await f.db.pool.query('UPDATE issues SET security_level_id=$1 WHERE id=$2',[level.id,child.id]);
      for (const issue of [epic,related])
        await response(await f.request(f.admin,'/issues/'+issue.key+'/security','PUT',{levelId:level.id}),204);
    } else {
      t.after(registerIssueVisibility((access,actor,deleted)=>{
        const visible = defaultIssueVisibility(access,actor,deleted);
        return actor.id===f.member.id ? {sql:`SELECT i.* FROM (${visible.sql}) i WHERE NOT (i.id=ANY(string_to_array($${visible.values.length+1},',')::uuid[]))`,
          values:[...visible.values,hidden.join(',')]} : visible;
      }));
    }
    for (const route of ['children','subtasks','links','history','activity']) {
      await t.test(route,async ()=>{
        const page = await response<Page<unknown>>(await f.request(f.admin,path+'/'+route+'?limit=1'),200);
        assert.equal(page.items.length,1);
        assert.deepEqual(await response(await f.request(f.member,path+'/'+route+'?limit=1'),200),empty);
      });
    }
    await t.test('parent in hierarchy, card and list',async ()=>{
      assert.equal((await response<Issue>(await f.request(f.admin,path+'/parent'),200)).id,epic.id);
      assert.equal(await response(await f.request(f.member,path+'/parent'),200),null);
      assert.equal((await response<Issue>(await f.request(f.member,path),200)).parentId,null);
      const page=await response<Page<Issue>>(await f.request(f.member,f.list),200);
      assert.deepEqual(page.items.map(i=>[i.id,i.parentId]),[[parent.id,null]]);
    });
    const history=await response<Page<IssueHistory>>(await f.request(f.admin,path+'/history'),200);
    assert.deepEqual(new Set(history.items.map(item=>item.field)),new Set(['link','parentId']));
  });
}

test('assigning an issue evaluates conditional grants for the author and the new assignee', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query(`UPDATE permission_rules SET principals=$2 WHERE action=$1`, ['issue.view',['author','assignee']]);
  await f.db.pool.query(`UPDATE permission_rules SET principals=$2 WHERE action=$1`, ['issue.assign',['author']]);
  await allowViewerAssignment(f.db);
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{
    title:'Подготовить акт сверки расчётов',assigneeId:f.viewer.id,
  }),201);
  const path = '/issues/'+issue.key;
  assert.equal((await response<Issue>(await f.request(f.viewer,path),200)).assigneeId,f.viewer.id);
  await rejected(await f.request(f.viewer,path,'PATCH',{assigneeId:f.admin.id}),403,'FORBIDDEN');
  assert.equal((await response<Issue>(await f.request(f.member,path,'PATCH',{assigneeId:f.admin.id}),200)).assigneeId,f.admin.id);
  await rejected(await f.request(f.viewer,path),404,'NOT_FOUND');
  assert.equal((await response<Issue>(await f.request(f.admin,path),200)).id,issue.id);
});
