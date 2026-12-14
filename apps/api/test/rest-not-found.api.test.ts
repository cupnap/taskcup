import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {issueFixture, response} from './issues-fixture';

const rest = '/rest/api/3';
const agile = '/rest/agile/1.0';
const missing = '9876543210123';
const notFound = {error:{code:'NOT_FOUND',message:'Ресурс не найден.'}};
type Created = {id:string;key:string};

test('REST route registry masks private resources and restricted children with identical 404 responses', async t => {
  const f = await issueFixture(t);
  const cage = await f.project('CAGE');
  const make = async (key:string, summary:string) => response<Created>(
    await f.request(f.admin,'/..'+rest+'/issue','POST',{fields:{project:{key},summary}}),201);
  const hidden = await make(cage.key,'Закрытый список допуска');
  const visible = await make(f.main.key,'Открытая ведомость');
  const issuePath = rest+'/issue/'+visible.key;
  const comment = await response<{id:string}>(await f.request(f.admin,'/..'+issuePath+'/comment','POST',{
    body:'Доступ для дежурных',visibility:{type:'role',identifier:'admin'},properties:[{key:'probe',value:1}],
  }),201);
  const worklog = await response<{id:string}>(await f.request(f.admin,'/..'+issuePath+'/worklog','POST',{
    timeSpentSeconds:3600,started:'2026-11-28T10:00:00Z',visibility:{type:'role',identifier:'admin'},
    properties:[{key:'probe',value:1}],
  }),201);
  const {rows:[resource]} = await f.db.pool.query<{project:string;board:string;type:string}>(`
    SELECT p.rest_id::text AS project,b.rest_id::text AS board,t.id AS type
    FROM projects p JOIN boards b ON b.project_id=p.id AND b.kind='scrum'
    JOIN issue_types t ON t.project_id=p.id AND t.is_default WHERE p.id=$1`,[cage.id]);
  assert.ok(resource);
  const {rows:[component]} = await f.db.pool.query<{id:string}>(`
    INSERT INTO project_components(project_id,name) VALUES ($1,'Закрытый узел') RETURNING rest_id::text AS id`,[cage.id]);
  const {rows:[version]} = await f.db.pool.query<{id:string}>(`
    INSERT INTO release_versions(project_id,name,position) VALUES ($1,'Закрытая версия',1) RETURNING rest_id::text AS id`,[cage.id]);
  const sprint = await response<{id:number}>(await f.request(f.admin,'/..'+agile+'/sprint','POST',{
    originBoardId:resource.board,name:'Закрытый спринт',
  }),201);
  const {paths} = await response<{paths:Record<string,Record<string,unknown>>}>(await fetch(f.base+'/openapi.json'),200);
  const references:Record<string,[string,string]> = {
    issueIdOrKey:[hidden.id,missing],projectIdOrKey:[resource.project,missing],
    boardId:[resource.board,missing],sprintId:[String(sprint.id),missing],
    restComponentId:[component!.id,missing],restVersionId:[version!.id,missing],
    restCommentId:[comment.id,missing],worklogId:[worklog.id,missing],
  };
  const shared:Record<string,string> = {
    propertyKey:'probe',issueTypeId:resource.type,quickFilterId:randomUUID(),epicId:hidden.id,
  };
  const routes = Object.entries(paths).filter(([path,methods])=>{
    if ((!path.startsWith(rest+'/') || path.startsWith(rest+'/taskcup/')) && !path.startsWith(agile+'/')) return false;
    return !!methods.get && Object.keys(references).some(key=>path.includes('{'+key+'}'));
  });
  assert.ok(routes.length >= 30, 'registered Jira and Agile routes are covered');
  for (const [route] of routes) await t.test('GET '+route,async ()=>{
    const nestedActivity = route.includes('{restCommentId}') || route.includes('{worklogId}');
    const path = (side:0|1) => route.replace(/\{(\w+)\}/g,(_match,key:string)=>{
      if (key==='issueIdOrKey' && nestedActivity) return visible.key;
      const value = references[key]?.[side] ?? shared[key];
      assert.ok(value,'Fixture for '+key);
      return value;
    });
    const query = route.endsWith('/estimation') ? '?boardId='+resource.board : '';
    const unavailable = await response(await f.request(f.member,'/..'+path(1)+query),404);
    assert.deepEqual(unavailable,notFound);
    assert.deepEqual(await response(await f.request(f.member,'/..'+path(0)+query),404),unavailable);
  });

  await response(await f.request(f.admin,'/..'+rest+'/comment/'+comment.id+'/properties/probe'),200);
  await response(await f.request(f.admin,'/..'+issuePath+'/worklog/'+worklog.id+'/properties/probe'),200);
  await response(await f.request(f.admin,'/..'+rest+'/component/'+component!.id),200);
  await response(await f.request(f.admin,'/..'+agile+'/sprint/'+sprint.id),200);
  for (const [route,method,body] of [
    [rest+'/comment/{id}/properties/probe','PUT',true],
    [rest+'/comment/{id}/properties/probe','DELETE',undefined],
    [agile+'/sprint/{id}','POST',{name:'График отгрузки'}],
    [agile+'/sprint/{id}','DELETE',undefined],
  ] as const) {
    const id = route.startsWith(agile) ? String(sprint.id) : comment.id;
    const call = async (target:string) => response(await f.request(f.member,'/..'+route.replace('{id}',target),method,body),404);
    assert.deepEqual(await call(missing),notFound);
    assert.deepEqual(await call(id),notFound);
  }

  const {rows:[link]} = await f.db.pool.query<{id:string}>(`
    INSERT INTO issue_links(source_id,target_id,kind)
    SELECT a.id,b.id,'blocks' FROM issues a,issues b WHERE a.rest_id=$1 AND b.rest_id=$2 RETURNING rest_id::text AS id`,
    [visible.id,hidden.id]);
  for (const [name,body] of [
    ['fields.components',(id:string)=>({fields:{components:[{id}]}})],
    ['update.issuelinks remove',(id:string)=>({update:{issuelinks:[{remove:{id}}]}})],
  ] as const) await t.test(name,async ()=>{
    const privateId = name==='fields.components' ? component!.id : link!.id;
    const update = async (id:string) => response(await f.request(f.member,'/..'+issuePath,'PUT',body(id)),404);
    assert.deepEqual(await update(privateId),await update(missing));
  });
  assert.equal((await f.db.pool.query('SELECT 1 FROM issue_links WHERE rest_id=$1',[link!.id])).rowCount,1);
  await response(await f.request(f.admin,'/..'+issuePath,'PUT',{update:{issuelinks:[{remove:{id:link!.id}}]}}),204);
});

test('Jira bulk and single create agree for private and absent project selectors', async t => {
  const f = await issueFixture(t);
  const cage = await f.project('CAGE');
  const {rows:[privateProject]} = await f.db.pool.query<{id:string}>('SELECT rest_id::text AS id FROM projects WHERE id=$1',[cage.id]);
  const input = (project:{key:string}|{id:string}) => ({fields:{project,summary:'Сверить журнал приёмки'}});
  const post = (body:unknown,bulk = true) => f.request(f.member,'/..'+rest+'/issue'+(bulk?'/bulk':''),'POST',body);
  const hidden = [input({key:'CAGE'}),input({id:privateProject!.id})];
  const absent = [input({key:'NOPE'}),input({id:missing})];
  for (const issue of [...hidden,...absent]) assert.deepEqual(await response(await post(issue,false),404),notFound);
  assert.deepEqual(await response(await post({issueUpdates:hidden}),404),notFound);
  assert.deepEqual(await response(await post({issueUpdates:absent}),404),notFound);
  const mixed = await response<{issues:Created[];errors:{failedElementNumber:number; status:number;elementErrors:unknown}[]}>(
    await post({issueUpdates:[hidden[0],input({key:'SHIP'}),absent[0]]}),201);
  assert.match(mixed.issues[0]!.key,/^SHIP-/);
  assert.deepEqual(mixed.errors,[
    {failedElementNumber:0,status:404,elementErrors:notFound},
    {failedElementNumber:2,status:404,elementErrors:notFound},
  ]);
  await response(await post({issueUpdates:[input({id:'-1'})]}),400);
});
