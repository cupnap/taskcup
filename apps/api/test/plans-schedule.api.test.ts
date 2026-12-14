import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Issue, PlanCapacity, PlanScheduleResult} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

test('schedule preview respects dependency ordering and iteration capacity without modifying issues', async t => {
  const f = await issueFixture(t);
  const create = async (title:string) => response<Issue>(await f.request(f.admin,f.list,'POST',{
    title, extensions:{storyPoints:7},
  }),201);
  const loading = await create('Замер температуры перед погрузкой');
  const transit = await create('Межскладская перевозка');
  await f.db.pool.query(
    "INSERT INTO issue_links(source_id,target_id,kind) VALUES($1,$2,'blocks')", [loading.id,transit.id],
  );
  const plan = await response<{id:string}>(await f.request(f.admin,'/plans','POST',{
    name:'График холодной цепи',sources:[{kind:'project',id:f.main.id}],access:'authenticated',
  }),201);
  const url = '/plans/' + plan.id;
  const team = {id:randomUUID(),name:'Логистика',teamId:null,boardId:null,unit:'points',capacity:8,members:1,iterationDays:7};
  const first = {id:randomUUID(),teamId:team.id,sprintId:null,name:'Первый рейс',start:'2028-02-07',end:'2028-02-13',capacity:null};
  const second = {...first,id:randomUUID(),name:'Второй рейс',start:'2028-02-14',end:'2028-02-20'};
  await response(await f.request(f.admin,url + '/planning','PUT',{
    version:1,teams:[team],iterations:[first,second],allocations:[],releases:[],
  }),200);
  const capacity = await response<PlanCapacity>(await f.request(f.viewer,url + '/capacity'),200);
  assert.deepEqual(capacity.iterations.map(({capacity,planned}) => [capacity,planned]),[[8,0],[8,0]]);
  const preview = await response<PlanScheduleResult>(await f.request(f.admin,url + '/auto-schedule','POST',{start:first.start}),200);
  assert.deepEqual(preview.unscheduled,[]);
  assert.deepEqual(preview.changes.map(({issueId,patch}) => [issueId,patch]),[
    [loading.id,{start:first.start,end:'2028-02-11'}],
    [transit.id,{start:second.start,end:'2028-02-18'}],
  ]);
  const detail = await response<Issue>(await f.request(f.admin,'/issues/' + transit.key),200);
  assert.equal(detail.extensions?.targetDates,undefined);
  await response(await f.request(f.admin,'/issues/' + loading.key,'PATCH',{
    extensions:{storyPoints:4,targetDates:{end:'2028-02-11'}},
  }),200);
  const preserveEnd = await response<PlanScheduleResult>(await f.request(f.admin,url + '/auto-schedule','POST',{
    start:first.start,issueIds:[loading.id],
  }),200);
  assert.deepEqual(preserveEnd.changes.map(({patch}) => patch),[{start:first.start,end:'2028-02-11'}]);
  await rejected(await f.request(f.viewer,url + '/auto-schedule','POST',{start:first.start}),403,'FORBIDDEN');
  await rejected(await f.request(f.admin,url + '/auto-schedule','POST',{start:'2028-02-31'}),400,'INVALID_INPUT');
});
