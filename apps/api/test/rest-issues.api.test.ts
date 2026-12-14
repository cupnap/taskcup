import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {Issue} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

const rest = '/../rest/api/3/issue';
const description = {version:1, type:'doc', content:[{type:'paragraph', content:[
  {type:'text', text:'Передать груз к 16:30', marks:[{type:'strong'}]},
]}]};
type Created = {id:string; key:string; self:string};
type IssueView = Created & {fields: Record<string, unknown>};
const create = (project = 'SHIP', summary = 'Сверка накладной № 137') =>
  ({fields:{project:{key:project}, summary, description}});

test('Jira v3 issues use ADF and enforce issue visibility and write scopes', async t => {
  const f = await issueFixture(t);
  const post = (body:unknown) => f.request(f.member, rest, 'POST', body);
  const item = await response<Created>(await post(create()), 201);
  assert.equal(item.self, '/rest/api/3/issue/' + item.id);
  const selected = await response<IssueView>(await f.request(f.viewer, rest + '/' + item.key.toLowerCase() + '?fields=summary,description'), 200);
  assert.deepEqual(selected.fields, {summary:create().fields.summary, description});
  const {secret} = await response<{secret:string}>(await f.request(f.member, '/profile/tokens','POST',{
    name:'Чтение накладной',scopes:['read'],
  }),201);
  const bearer = (path:string, method = 'GET', body?:unknown) => fetch(new URL('/rest/api/3/issue' + path,f.base),{
    method, headers:{authorization:'Bearer ' + secret, 'content-type':'application/json'},
    body:body === undefined ? undefined : JSON.stringify(body),
  });
  assert.equal((await bearer('/' + item.id)).status, 200);
  await rejected(await bearer('/'+item.key,'PUT',{fields:{summary:'Строка для изменения'}}),403,'FORBIDDEN');
  await rejected(await f.request(f.viewer, rest,'POST',create()),403,'FORBIDDEN');
  await rejected(await post({fields:{...create().fields, description:{type:'doc',version:1,content:[{type:'iframe'}]}}}),400,'INVALID_INPUT');
  await rejected(await f.request(f.member, rest + '/BAD-2147483648'),400,'INVALID_INPUT');
  const hidden = await response(await f.request(f.outsider,rest+'/'+item.id),404);
  assert.deepEqual(hidden,await response(await f.request(f.outsider,rest+'/SHIP-987654'),404));
  await response(await f.request(f.member,rest+'/'+item.id,'PUT',{fields:{description:{version:1,type:'doc',content:[]}}}),204);
  const changed = await response<IssueView>(await f.request(f.member,rest+'/'+item.id),200);
  assert.deepEqual(changed.fields.description,{version:1,type:'doc',content:[]});
  await rejected(await f.request(f.viewer,rest+'/'+item.id,'DELETE'),403,'FORBIDDEN');
  await response(await f.request(f.admin,rest+'/'+item.id,'DELETE'),204);
  await rejected(await f.request(f.member,rest+'/'+item.id),404,'NOT_FOUND');

  const path = await response<Record<string,any>>(await fetch(f.base+'/openapi.json'),200);
  const request = path.paths['/rest/api/3/issue'].post;
  assert.deepEqual(request.servers,[{url:'/'}]);
  assert.deepEqual(request.requestBody.content['application/json'].schema.properties.fields.properties.description.anyOf[0],
    {$ref:'#/components/schemas/AdfDocument'});
  const operations = path.paths['/rest/api/3/issue/bulkfetch'].post;
  assert.ok(operations['x-token-scopes'].includes('read'));
  assert.equal(operations.requestBody.content['application/json'].schema.properties.issueIdsOrKeys.maxItems,100);
  assert.equal(path.paths['/rest/api/3/issue/bulk'].post.requestBody.content['application/json'].schema.properties.issueUpdates.maxItems,50);
});

test('Jira v3 bulk create caps requests at 50 and isolates invalid or forbidden entries', async t => {
  const f = await issueFixture(t);
  const post = (issueUpdates:unknown[]) => f.request(f.member,rest+'/bulk','POST',{issueUpdates});
  await rejected(await post(Array.from({length:51},()=>create())),400,'INVALID_INPUT');
  const other = await f.project('PACK');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'member')",[other.id,f.member.id]);
  await f.project('SEAL');
  const invalidCustomField = 'customfield_' + randomUUID();
  const mixed = await response<{issues:Created[]; errors:{failedElementNumber:number; status:number}[]}>(await post([
    create('SHIP','Проверка реестра'),create('SEAL'),
    {fields:{...create('SHIP','Требуется откат записи').fields,[invalidCustomField]:'Недоступный контекст'}},
    create('PACK','Реестр по складу'),
  ]),201);
  assert.deepEqual(mixed.issues.map(issue=>issue.key.split('-')[0]),['SHIP','PACK']);
  assert.deepEqual(mixed.errors.map(({failedElementNumber,status})=>[failedElementNumber,status]),[[1,404],[2,400]]);
  const result = await response<{issues:Created[];errors:unknown[]}>(await post(
    Array.from({length:50},(_,index)=>create('SHIP','Проверка после разгрузки № '+index)),
  ),201);
  assert.equal(result.issues.length,50);
  assert.equal(result.issues[0]?.key,'SHIP-2');
  assert.deepEqual(result.errors,[]);
  const {rows} = await f.db.pool.query<{issueIds: string[]}>(
    `SELECT ARRAY(SELECT i.rest_id::text FROM bulk_task_items b JOIN issues i ON i.id=b.issue_id WHERE task_id=(e.payload->>'taskId')::uuid
      AND error_code IS NULL ORDER BY item_index) AS "issueIds" FROM outbox_events e
      JOIN bulk_tasks t ON t.id=(e.payload->>'taskId')::uuid WHERE e.type='bulk.completed' AND t.total=50`,
  );
  assert.deepEqual(rows,[{issueIds:result.issues.map(issue=>issue.id)}]);
});

test('Jira v3 bulk fetch caps requests at 100 and equates missing and private issue errors', async t => {
  const f = await issueFixture(t);
  const createLocal = async (project:string) => response<Issue>(await f.request(f.admin,'/projects/'+project+'/issues','POST',{title:'Упаковка'}),201);
  const one = await createLocal(f.main.id);
  const privateProject = await f.project('SEAL');
  const hidden = await createLocal(privateProject.id);
  const bulk = (issueIdsOrKeys:unknown[], fields?:string[]) => f.request(f.viewer,rest+'/bulkfetch','POST',{issueIdsOrKeys,fields});
  await rejected(await bulk(Array.from({length:101},()=>randomUUID())),400,'INVALID_INPUT');
  await rejected(await bulk(['SHIP-2147483648']),400,'INVALID_INPUT');
  const missing = randomUUID();
  const result = await response<{issues: IssueView[]; issueErrors:{issueIdOrKey:string; error:unknown}[]}>(
    await bulk([one.key.toLowerCase(), hidden.key, missing, one.id],['summary']),200);
  assert.deepEqual(result.issues.map(({key,fields})=>({key,fields})),[{key:one.key,fields:{summary:one.title}}]);
  assert.deepEqual(result.issueErrors.map(entry=>entry.issueIdOrKey),[hidden.key,missing]);
  assert.deepEqual(result.issueErrors[0]?.error,result.issueErrors[1]?.error);
});

test('Jira v3 create and edit metadata expose writable fields by issue type and permission', async t => {
  const f = await issueFixture(t);
  const {issueTypes} = await response<{issueTypes:{id:string;name:string;subtask:boolean}[]}>(
    await f.request(f.member,rest+'/createmeta/SHIP/issuetypes'),200);
  assert.ok(issueTypes.length > 0);
  const options = await response<{fields:{fieldId:string;required:boolean}[]}>(await f.request(
    f.member,rest+'/createmeta/'+f.main.id+'/issuetypes/'+issueTypes[0]!.id),200);
  assert.ok(options.fields.some(field=>field.fieldId==='summary' && field.required));
  await rejected(await f.request(f.viewer,rest+'/createmeta/SHIP/issuetypes'),403,'FORBIDDEN');
  await rejected(await f.request(f.member,rest+'/createmeta/SHIP/issuetypes/not-a-type'),400,'INVALID_INPUT');
  const item = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Снабжение'}),201);
  const edit = await response<{fields:Record<string,{operations:string[]}>}>(
    await f.request(f.member,rest+'/'+item.id+'/editmeta'),200);
  assert.deepEqual(edit.fields.summary?.operations,['set']);
  assert.equal(edit.fields.status,undefined);
  assert.deepEqual(await response(await f.request(f.viewer,rest+'/'+item.key+'/editmeta'),200),{fields:{}});
});

test('Jira v3 transitions, assignments, changelog, watches and votes use existing issue policies', async t => {
  const f = await issueFixture(t);
  const issue = await response<Created>(await f.request(f.admin,rest,'POST',create()),201);
  const path = rest+'/'+issue.id;
  await rejected(await f.request(f.viewer,path+'/assignee','PUT',{accountId:f.member.id}),403,'FORBIDDEN');
  await response(await f.request(f.member,path+'/assignee','PUT',{accountId:f.member.id}),204);
  const detail = await response<IssueView>(await f.request(f.viewer,path+'?fields=assignee'),200);
  assert.equal((detail.fields.assignee as {accountId:string}).accountId,f.member.id);
  const {transitions} = await response<{transitions:{id:string;to:{id:string}}[]}>(
    await f.request(f.member,path+'/transitions'),200);
  assert.ok(transitions.length);
  await response(await f.request(f.member,path+'/transitions','POST',{transition:{id:transitions[0]!.id}}),204);
  await rejected(await f.request(f.member,path+'/transitions','POST',{transition:{id:'wrong'}}),400,'INVALID_INPUT');
  const history = await response<{values:{items:{field:string}[]}[]}>(await f.request(f.viewer,path+'/changelog'),200);
  assert.ok(history.values.flatMap(change=>change.items).some(change=>change.field==='status'));
  await response(await f.request(f.viewer,path+'/watchers','POST',f.viewer.id),204);
  const watched = await response<{isWatching:boolean}>(await f.request(f.viewer,path+'/watchers'),200);
  assert.equal(watched.isWatching,true);
  await rejected(await f.request(f.member,path+'/watchers','POST',f.outsider.id),403,'FORBIDDEN');
  await response(await f.request(f.viewer,path+'/watchers?accountId='+f.viewer.id,'DELETE'),204);
  await rejected(await f.request(f.admin,path+'/votes','POST'),403,'FORBIDDEN');
  await response(await f.request(f.member,path+'/votes','POST'),204);
  const voted = await response<{hasVoted:boolean;votes:number}>(await f.request(f.member,path+'/votes'),200);
  assert.equal(voted.hasVoted,true);
  assert.equal(voted.votes,1);
  await response(await f.request(f.member,path+'/votes','DELETE'),204);
  const nonexistent = await response(await f.request(f.outsider,rest+'/SHIP-987654'+'/votes'),404);
  assert.deepEqual(await response(await f.request(f.outsider,path+'/votes'),404),nonexistent);
});

test('Jira v3 issue properties round trip native JSON and stay issue-scoped', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Этикетка партии 15'}),201);
  const route = rest+'/'+issue.id+'/properties';
  const key = '/warehouse-status';
  await rejected(await f.request(f.viewer,route+key,'PUT',true),403,'FORBIDDEN');
  await response(await f.request(f.member,route+key,'PUT',true),201);
  assert.deepEqual(await response(await f.request(f.viewer,route+key),200),{key:'warehouse-status',value:true});
  const list = await response<{keys:{key:string}[]}>(await f.request(f.viewer,route),200);
  assert.deepEqual(list.keys.map(value=>value.key),['warehouse-status']);
  await response(await f.request(f.member,route+key,'PUT',null),200);
  assert.deepEqual(await response(await f.request(f.viewer,route+key),200),{key:'warehouse-status',value:null});
  const selected = await response<{issues:{fields:unknown;names:unknown;properties:unknown}[]}>(
    await f.request(f.viewer,rest+'/bulkfetch','POST',{
      fields:['summary'],fieldsByKeys:false,issueIdsOrKeys:[issue.key],expand:['names'],properties:['warehouse-status'],
    }),200);
  assert.deepEqual(selected.issues.map(({fields,names,properties})=>({fields,names,properties})),[
    {fields:{summary:issue.title},names:{summary:'Summary'},properties:{'warehouse-status':null}},
  ]);
  await rejected(await f.request(f.member,route+key,'PUT','я'.repeat(17000)),400,'INVALID_INPUT');
  await response(await f.request(f.member,route+key,'DELETE'),204);
  await rejected(await f.request(f.viewer,route+key),404,'NOT_FOUND');
  assert.deepEqual(await response(await f.request(f.outsider,route+key),404),
    await response(await f.request(f.outsider,rest+'/SHIP-987654/properties'+key),404));
});

test('Jira v3 bulk create rechecks revoked bearers after admission and rolls back the batch', async t => {
  const f = await issueFixture(t);
  const {id,secret} = await response<{id:string;secret:string}>(await f.request(f.member,'/profile/tokens','POST',{
    name:'Загрузка ведомости',scopes:['write'],
  }),201);
  const bearer = (path:string,body?:unknown) => fetch(new URL('/rest/api/3/issue'+path,f.base),{
    method:body===undefined?'GET':'POST', headers:{authorization:'Bearer '+secret,'content-type':'application/json'},
    body:body===undefined?undefined:JSON.stringify(body),
  });
  const existing = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Уже зарегистрирована'}),201);
  await response(await bearer('/'+existing.key),200);
  const client = await f.db.pool.connect();
  let pending:Promise<Response>|undefined;
  try {
    await client.query('BEGIN');
    await client.query('UPDATE api_tokens SET revoked_at=statement_timestamp() WHERE id=$1',[id]);
    pending = bearer('/bulk',{issueUpdates:[create(),create()]});
    let isWaiting = false;
    for (let check=0;check<60;check++) {
      const result = await f.db.pool.query(`SELECT FROM pg_stat_activity
        WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'SELECT t.id FROM api_tokens t JOIN users u%'`);
      if (result.rowCount) {
        isWaiting = true;
        break;
      }
      await delay(20);
    }
    assert.ok(isWaiting,'The batch must reach the token check while revocation is pending');
    await client.query('COMMIT');
    await rejected(await pending,401,'UNAUTHENTICATED');
  } finally {
    await client.query('ROLLBACK');
    client.release();
    await pending?.catch(()=>undefined);
  }
  const {rows} = await f.db.pool.query<{total:number}>('SELECT count(*)::int AS total FROM issues');
  assert.equal(rows[0]?.total,1);
});

test('Jira v3 deletes subtasks only when the caller opts in', async t => {
  const f = await issueFixture(t);
  const parent = await response<Created>(await f.request(f.admin,rest,'POST',create()),201);
  const {types} = await response<{types:{id:string;subtask:boolean}[]}>(await f.request(f.admin,f.options),200);
  const type = types.find(item=>item.subtask);
  assert.ok(type);
  const child = await response<Created>(await f.request(f.admin,rest,'POST',{
    fields:{...create('SHIP','Проверка пломбы').fields,issuetype:{id:type.id},parent:{key:parent.key}},
  }),201);
  await rejected(await f.request(f.admin,rest+'/'+parent.id,'DELETE'),400,'ISSUE_HAS_SUBTASKS');
  await rejected(await f.request(f.admin,rest+'/'+parent.id+'?deleteSubtasks=maybe','DELETE'),400,'INVALID_INPUT');
  await response(await f.request(f.admin,rest+'/'+child.id),200);
  await response(await f.request(f.admin,rest+'/'+parent.id+'?deleteSubtasks=true','DELETE'),204);
  await rejected(await f.request(f.admin,rest+'/'+child.id),404,'NOT_FOUND');
});
