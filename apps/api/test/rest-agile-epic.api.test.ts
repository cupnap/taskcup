import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue,IssueOptions} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

const agile = '/../rest/agile/1.0';
type Epic = {id:number; key:string; name:string; done:boolean};
type IssuePage = {issues:{id:string;fields:{summary?:string}}[]};

test('Agile epic CRUD, epic issue selection and backlog moves use the issue workflow (https://developer.atlassian.com/cloud/jira/software/rest/api-group-epic/)', async t => {
  const f = await issueFixture(t);
  const {request,admin,member,viewer,outsider} = f;
  const {types} = await response<IssueOptions>(await request(member,f.options),200);
  const epic = await response<Issue>(await request(member,f.list,'POST',{
    title:'Переоборудование участка приёмки',typeId:types.find(t => t.epic)!.id,
  }),201);
  const child = await response<Issue>(await request(member,f.list,'POST',{title:'Проверить пломбы шлюза'}),201);
  const {id:childId} = await response<{id:string}>(await request(viewer,agile+'/issue/'+child.key),200);
  const path = agile + '/epic/' + epic.key;
  assert.equal((await response<Epic>(await request(viewer,path),200)).name,epic.title);
  await rejected(await request(outsider,path),404,'NOT_FOUND');
  await rejected(await request(member,agile + '/epic/' + child.key),404,'NOT_FOUND');
  await rejected(await request(viewer,path,'POST',{name:'Ревизия'}),403,'FORBIDDEN');
  await rejected(await request(member,path,'POST',{done:'true'}),400,'INVALID_INPUT');
  const updated = await response<Epic>(await request(member,path,'POST',{name:'Ревизия ворот',done:true}),200);
  assert.deepEqual([updated.name,updated.done],['Ревизия ворот',true]);
  const nextEpic = await response<Issue>(await request(member,f.list,'POST',{
    title:'Ревизия склада',typeId:epic.typeId,
  }),201);
  const rankPath = agile + '/epic/' + nextEpic.id + '/rank';
  await rejected(await request(viewer,rankPath,'PUT',{rankBeforeEpic:epic.key}),403,'FORBIDDEN');
  await rejected(await request(member,rankPath,'PUT',{rankBeforeEpic:child.key}),404,'NOT_FOUND');
  await response(await request(member,rankPath,'PUT',{rankBeforeEpic:epic.key}),204);
  await rejected(await request(viewer,path + '/issue','POST',{issues:[child.key]}),403,'FORBIDDEN');
  await response(await request(member,path + '/issue','POST',{issues:[child.key]}),204);
  const attached = await response<IssuePage>(await request(viewer,path + '/issue?fields=summary'),200);
  assert.deepEqual(attached.issues.map(card => [card.id,card.fields]),[[childId,{summary:child.title}]]);
  await response(await request(member,agile + '/epic/none/issue','POST',{issues:[child.id]}),204);
  assert.deepEqual((await response<IssuePage>(await request(viewer,path + '/issue'),200)).issues,[]);
  assert.ok((await response<IssuePage>(await request(viewer,agile + '/epic/none/issue'),200)).issues.some(i => i.id === childId));

  const {rows:[board]} = await f.db.pool.query<{id:string}>("SELECT id FROM boards WHERE project_id=$1 AND kind='scrum'",[f.main.id]);
  const sprint = await response<{id:string}>(await request(member,agile+'/sprint','POST',{name:'Поставка автоматики',originBoardId:board!.id}),201);
  await response(await request(member,agile+'/sprint/'+sprint.id+'/issue','POST',{issues:[child.key]}),204);
  await response(await request(member,agile+'/backlog/issue','POST',{issues:[child.key]}),204);
  const moved = await response<IssuePage>(await request(admin,agile+'/board/'+board!.id+'/backlog'),200);
  assert.ok(moved.issues.some(i => i.id === childId));
});
