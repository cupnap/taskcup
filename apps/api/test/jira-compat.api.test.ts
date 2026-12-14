import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test, type TestContext} from 'node:test';
import type {IssueOptions,WorkflowScheme} from '@taskcup/shared';
import {AccessService} from '../src/core';
import {Issues} from '../src/modules/issues';
import {seedPerfIssues} from '../src/seed-perf';
import {until} from './fixtures/webhooks';
import {issueFixture, rejected, response, type IssueTestUser} from './issues-fixture';

type Issue = {id:string;key:string;self:string;fields:Record<string,unknown>};
const doc = {type:'doc',version:1,content:[{type:'paragraph',content:[{type:'text',text:'Смена поставщика',marks:[{type:'strong'}]}]}]};

async function fixture(t:TestContext) {
  const f = await issueFixture(t);
  const root = new URL(f.base).origin;
  async function token(person:IssueTestUser, scope:string) {
    const {secret,id} = await response<{secret:string;id:string}>(await f.request(person,'/profile/tokens','POST',{
      name:'Jira клиент',scopes:[scope],
    }),201);
    const {rows:[owner]} = await f.db.pool.query<{email:string}>('SELECT email FROM users WHERE id=$1',[person.id]);
    return {id,secret,authorization:basic(owner!.email.toUpperCase(),secret)};
  }
  function jira(version:number,path:string,authorization?:string,method='GET',body?:unknown,headers?:Record<string,string>) {
    return fetch(root+'/rest/api/'+version+path,{
      method,headers:{...headers,...(authorization && {authorization}),'content-type':'application/json'},
      body:body===undefined ? undefined : JSON.stringify(body),
    });
  }
  return {...f,token,root,jira};
}
const basic = (user:string,token:string) => 'Basic '+Buffer.from(user+':'+token).toString('base64');

test('Jira REST 2/3 issue representation and Basic token ownership (developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/)',async t=>{
  const f = await fixture(t);
  const read = await f.token(f.member,'read');
  const issue = await response<{id:string;key:string}>(await f.request(f.admin,f.list,'POST',{
    title:'Отгрузка в Севилью',description:doc,labels:['Поставщик'],
  }),201);
  const denied = await f.jira(2,'/issue/'+issue.key);
  assert.equal(denied.status,401);
  assert.match(denied.headers.get('www-authenticate') ?? '',/^Basic /);
  for (const authorization of ['Basic ???',basic('somebody@example.test',read.secret)])
    await response(await f.jira(3,'/issue/'+issue.id,authorization),401);
  const {rows:[unused]} = await f.db.pool.query<{last_used_at:Date|null}>('SELECT last_used_at FROM api_tokens WHERE id=$1',[read.id]);
  assert.equal(unused?.last_used_at,null,'a mismatched Basic owner cannot update token use metadata');
  const v2 = await response<Issue>(await f.jira(2,'/issue/'+issue.key.toLowerCase(),read.authorization),200);
  assert.deepEqual([v2.id,v2.key,v2.fields.summary,v2.fields.description],[issue.id,issue.key,'Отгрузка в Севилью','*Смена поставщика*']);
  const v3 = await response<Issue>(await f.jira(3,'/issue/'+issue.id+'?fields=summary,description',read.authorization),200);
  assert.deepEqual(v3.fields,{summary:'Отгрузка в Севилью',description:doc});
  const {rows:[publicId]} = await f.db.pool.query<{id:string}>('SELECT rest_id::text AS id FROM issues WHERE id=$1',[issue.id]);
  assert.equal(v3.id,publicId?.id);
  assert.ok(v3.self.endsWith('/rest/api/3/issue/'+v3.id));
  await response(await f.jira(3,'/issue/не-id',read.authorization),400);
  await response(await f.jira(2,'/issue/'+issue.id,undefined,'GET',undefined,{cookie:f.member.cookie}),401);
  await response(await f.jira(3,'/issue/'+issue.id,undefined,'GET',undefined,{cookie:f.member.cookie}),200);
  const hidden = await f.project('HIDE');
  const secretIssue = await response<{key:string}>(await f.request(f.admin,'/projects/'+hidden.id+'/issues','POST',{title:'Закрыто'}),201);
  for (const resource of ['', '/comment','/transitions']) {
    assert.deepEqual(await response(await f.jira(2,'/issue/'+secretIssue.key+resource,read.authorization),404),
      await response(await f.jira(2,'/issue/MISS-123'+resource,read.authorization),404));
  }
  await response(await f.request(f.member,'/profile/tokens/'+read.id,'DELETE'),204);
  await response(await f.jira(2,'/issue/'+issue.key,read.authorization),401);
});

test('Jira JQL search accepts legacy startAt and v3 signed nextPageToken (developer.atlassian.com/server/jira/platform/rest/v10000/api-group-search/)',async t=>{
  const f = await fixture(t);
  const read = await f.token(f.member,'read');
  const outsider = await f.token(f.outsider,'read');
  for (const title of ['Заказ 1','Заказ 2','Заказ 3'])
    await response(await f.request(f.admin,f.list,'POST',{title}),201);
  const jql = 'project = SHIP ORDER BY key ASC';
  const search = new URLSearchParams({jql,maxResults:'1',fields:'summary',startAt:'1'});
  const legacy = await response<{startAt:number;maxResults:number;total:number;issues:Issue[]}>(await f.jira(2,'/search?'+search,read.authorization),200);
  assert.equal(legacy.startAt,1);
  assert.equal(legacy.total,3);
  assert.deepEqual(legacy.issues.map(item=>item.fields),[{summary:'Заказ 2'}]);
  const first = await response<{nextPageToken:string;isLast:boolean;issues:Issue[]}>(await f.jira(3,'/search/jql',read.authorization,'POST',{
    jql,maxResults:1,fields:['summary'],
  }),200);
  assert.deepEqual(first.issues.map(item=>item.fields),[{summary:'Заказ 1'}]);
  assert.ok(first.nextPageToken);
  const second = await response<typeof first>(await f.jira(3,'/search/jql',read.authorization,'POST',{
    jql,maxResults:2,nextPageToken:first.nextPageToken,fields:['summary'],
  }),200);
  assert.deepEqual(second.issues.map(item=>item.fields.summary),['Заказ 2','Заказ 3']);
  assert.equal(second.isLast,true);
  for (const input of [{jql:'summary = ('},{jql,maxResults:-1},{jql,nextPageToken:'bad'}])
    await response(await f.jira(3,'/search/jql',read.authorization,'POST',input),400);
  const noResults = await response<{total:number;issues:Issue[]}>(await f.jira(2,'/search',outsider.authorization,'POST',{jql:'ORDER BY key'}),200);
  assert.deepEqual([noResults.total,noResults.issues],[0,[]]);
});

test('Jira legacy search accepts offsets beyond 1000 and truncates oversized pages (support.atlassian.com/jira/kb/handling-jql-rest-api-searching-exceeding-max_result_window-in-jira/)',async t=>{
  const f = await fixture(t);
  const total = 1130;
  const order = await seedPerfIssues(f.db.pool,'ORDERS',total,{analyze:false});
  const keys = Array.from({length:total},(_,i)=>'ORDERS-'+(i+1)).sort();
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'viewer')",[order.id,f.viewer.id]);
  const read = await f.token(f.viewer,'read');
  const jql = 'project = ORDERS ORDER BY key ASC';
  type Search = {startAt:number;maxResults:number;total:number;issues:Issue[];nextPageToken?:string};
  const firstPage = {jql,startAt:'0',maxResults:'1000',fields:'summary'};
  const legacy = (params:Record<string,string>)=>f.jira(2,'/search?'+new URLSearchParams(params),read.authorization);

  await t.test('maxResults is clamped to 100 for both GET and POST',async ()=>{
    const page = await response<Search>(await legacy(firstPage),200);
    assert.equal(page.maxResults,100);
    assert.equal(page.issues.length,100);
    assert.ok(page.nextPageToken);
    const next = await response<Search>(await f.jira(2,'/search',read.authorization,'POST',{
      jql,maxResults:101,nextPageToken:page.nextPageToken,fields:['summary'],
    }),200);
    assert.equal(next.maxResults,100);
    assert.equal(next.issues.length,100);
    assert.deepEqual(next.issues.map(issue=>issue.key),keys.slice(100,200));
    const enhanced = await response<{issues:Issue[];isLast:boolean}>(await f.jira(3,
      '/search/jql?'+new URLSearchParams(firstPage),read.authorization),200);
    assert.equal(enhanced.issues.length,100);
    assert.equal(enhanced.isLast,false);
  });
  await t.test('startAt 1001 selects the requested page and 5000 yields an empty page',async ()=>{
    const deep = await response<Search>(await legacy({...firstPage,startAt:'1001',maxResults:'2'}),200);
    assert.deepEqual([deep.startAt,deep.total,deep.issues.map(issue=>issue.key)],[1001,total,keys.slice(1001,1003)]);
    assert.ok(deep.nextPageToken);
    const nextPage = await response<Search>(await legacy({
      ...firstPage,maxResults:'2',nextPageToken:deep.nextPageToken,
    }),200);
    assert.deepEqual(nextPage.issues.map(issue=>issue.key),keys.slice(1003,1005));
    const empty = await response<Search>(await legacy({...firstPage,startAt:'5000',maxResults:'2'}),200);
    assert.deepEqual([empty.startAt,empty.total,empty.issues],[5000,total,[]]);
    const countOnly = await response<Search>(await legacy({...firstPage,startAt:'5000',maxResults:'0'}),200);
    assert.deepEqual([countOnly.startAt,countOnly.total,countOnly.issues],[5000,total,[]]);
    await rejected(await legacy({...firstPage,startAt:'9999',maxResults:'2'}),400,'INVALID_INPUT');
  });
  await t.test('offset and size reject garbage with the Taskcup error contract',async ()=>{
    for (const query of [{startAt:'x'}, {startAt:'-1'}, {maxResults:'-1'}, {maxResults:'4.5'}, {maxResults:'1e2'}])
      await rejected(await legacy({...firstPage,...query}),400,'INVALID_INPUT');
  });
});

test('Jira search and issue fields accept comma-separated lists with a trailing separator (developer.atlassian.com/server/jira/platform/rest/v11003/api-group-search/)',async t=>{
  const f = await fixture(t);
  const read = await f.token(f.member,'read');
  const title = 'Проверить согласование возврата';
  const issue = await response<{key:string}>(await f.request(f.admin,f.list,'POST',{title,description:'Нужен акт'}),201);
  const search = new URLSearchParams({jql:'project = SHIP',fields:'summary,'});
  const page = await response<{issues:Issue[]}>(await f.jira(2,'/search?'+search,read.authorization),200);
  assert.deepEqual(page.issues.map(item=>item.fields),[{summary:title}]);
  const query = new URLSearchParams([['fields','summary,'],['fields','description ,']]);
  const detail = await response<Issue>(await f.jira(2,'/issue/'+issue.key+'?'+query,read.authorization),200);
  assert.deepEqual(detail.fields,{summary:title,description:'Нужен акт'});
  await rejected(await f.jira(2,'/search?fields=summary%00,',read.authorization),400,'INVALID_INPUT');
});

test('Jira comment offsets and cursor continuation obey the same page-size cap',async t=>{
  const f = await fixture(t);
  const read = await f.token(f.member,'read');
  const issue = await response<{id:string;key:string}>(await f.request(f.member,f.list,'POST',{title:'Приёмка партий'}),201);
  await f.db.pool.query(`INSERT INTO issue_comments(issue_id,author_id,body,created_at)
    SELECT $1,$2,'Накладная № '||n,'2025-09-01'::timestamptz+n*interval '1 hour'
    FROM generate_series(1,1110) n`,[issue.id,f.member.id]);
  const get = (params:Record<string,string>)=>f.jira(2,'/issue/'+issue.key+'/comment?'+new URLSearchParams(params),read.authorization);
  type Comments = {startAt:number;maxResults:number;total:number;nextPageToken?:string;comments:{body:string}[]};
  const page = await response<Comments>(await get({startAt:'1001',maxResults:'1000'}),200);
  assert.deepEqual([page.startAt,page.maxResults,page.total,page.comments.length],[1001,100,1110,100]);
  assert.equal(page.comments[0]?.body,'Накладная № 1002');
  assert.equal(page.comments.at(-1)?.body,'Накладная № 1101');
  assert.ok(page.nextPageToken);
  const remaining = await response<Comments>(await get({nextPageToken:page.nextPageToken}),200);
  assert.equal(remaining.comments[0]?.body,'Накладная № 1102');
  assert.equal(remaining.comments.length,9);
});

test('native and Jira DELETE require Delete Issues independently of Edit Issues (developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-issue-issueidorkey-delete)',async t=>{
  const f = await fixture(t);
  const member = await f.token(f.member,'write');
  const viewer = await f.token(f.viewer,'write');
  const create = async (title:string)=>response<{key:string}>(await f.request(f.admin,f.list,'POST',{title}),201);
  const native = '/issues/'+(await create('Отозвать заявку на поставку')).key;
  const jira = '/issue/'+(await create('Отозвать расчёт маршрута')).key;
  await response(await f.request(f.member,native,'PATCH',{title:'Уточнить причину отзыва'}),200);
  await rejected(await f.request(f.member,native,'DELETE'),403,'FORBIDDEN');
  await rejected(await f.jira(3,jira,member.authorization,'DELETE'),403,'FORBIDDEN');
  assert.deepEqual(await response(await f.request(f.outsider,native,'DELETE'),404),
    await response(await f.request(f.outsider,'/issues/NONE-123','DELETE'),404));
  await rejected(await f.request(f.viewer,'/issues/не-ключ','DELETE'),400,'INVALID_INPUT');
  await f.db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'role:viewer') WHERE action='issue.delete'");
  await rejected(await f.request(f.viewer,native,'PATCH',{title:'Нет права редактирования'}),403,'FORBIDDEN');
  await response(await f.request(f.viewer,native,'DELETE'),204);
  await response(await f.jira(3,jira,viewer.authorization,'DELETE'),204);
  await rejected(await f.request(f.viewer,native),404,'NOT_FOUND');
  await rejected(await f.jira(3,jira,viewer.authorization),404,'NOT_FOUND');
});

test('Jira hides inaccessible issues, comments, projects and parent references like missing resources',async t=>{
  const f = await fixture(t);
  const read = await f.token(f.member,'read');
  const write = await f.token(f.member,'write');
  const hidden = await f.project('VAULT');
  const issue = await response<{id:string;key:string}>(await f.request(f.admin,'/projects/'+hidden.id+'/issues','POST',{
    title:'Закрытый расчёт для перевозчика',
  }),201);
  const comment = await response<{id:string}>(await f.request(f.admin,'/issues/'+issue.key+'/comments','POST',{
    body:'Договор доступен только закупкам',
  }),201);
  const visible = await response<{key:string}>(await f.request(f.member,f.list,'POST',{title:'Запрос на перевозку'}),201);
  const missingId = randomUUID();
  const parent = '/issue/'+visible.key;
  const hiddenPath = '/issue/'+issue.key;
  const missingPath = '/issue/NONE-123';
  const same = async (hiddenRequest:Promise<Response>,missingRequest:Promise<Response>,status = 404)=>{
    assert.deepEqual(await response(await hiddenRequest,status),await response(await missingRequest,status));
  };
  const get = (path:string)=>f.jira(2,path,read.authorization);
  for (const suffix of ['', '/comment','/transitions']) await same(get(hiddenPath+suffix),get(missingPath+suffix));
  await same(get('/issue/'+issue.id),get('/issue/'+missingId));
  await same(get(hiddenPath+'/comment/'+comment.id),get(missingPath+'/comment/'+missingId));
  await same(get(parent+'/comment/'+comment.id),get(parent+'/comment/'+missingId));
  for (const [method,suffix,body] of [
    ['PUT','',{fields:{summary:'Открыть расчёт'}}],
    ['DELETE','',undefined],
    ['POST','/comment',{body:'Проверить условия'}],
  ] as const) await same(f.jira(2,hiddenPath+suffix,write.authorization,method,body),f.jira(2,missingPath+suffix,write.authorization,method,body));
  const create = (project:{id:string}|{key:string})=>f.jira(2,'/issue',write.authorization,'POST',{
    fields:{project,summary:'Подготовить согласование'},
  });
  await same(create({key:hidden.key}),create({key:'NONE'}));
  await same(create({id:hidden.id}),create({id:missingId}));
  const reparent = (id:string)=>f.jira(2,parent,write.authorization,'PUT',{fields:{parent:{id}}});
  await same(reparent(issue.id),reparent(missingId));
  const search = (jql:string)=>get('/search?'+new URLSearchParams({jql}));
  await same(search('project = VAULT'),search('project = NONE'),200);
  await same(search('key = '+issue.key),search('key = NONE-123'),200);
  const stillVisible = await response<Issue>(await get(parent),200);
  assert.equal(stillVisible.key,visible.key);
});

test('Jira rejects malformed path identifiers, search bodies and query parameters with 4xx',async t=>{
  const f = await fixture(t);
  const read = await f.token(f.member,'read');
  const write = await f.token(f.member,'write');
  const issue = await response<{id:string;key:string}>(await f.request(f.member,f.list,'POST',{title:'Проверить накладную'}),201);
  const path = '/issue/'+issue.key;
  for (const invalid of [
    '/issue/SHIP-99999999999999999999','/issue/%E0%A4%A','/issue/a%00b',
    path+'/transitions?transitionId=abc',path+'/comment?orderBy=abc',path+'/comment/не-id',
  ]) await rejected(await f.jira(2,invalid,read.authorization),400,'INVALID_INPUT');
  const malformed = await fetch(f.root+'/rest/api/2/search',{
    method:'POST',headers:{authorization:read.authorization,'content-type':'application/json'},body:'{"jql":',
  });
  await rejected(malformed,400,'INVALID_INPUT');
  for (const body of [[1],{jql:123}])
    await rejected(await f.jira(2,'/search',read.authorization,'POST',body),400,'INVALID_INPUT');
  const missing = randomUUID();
  for (const [fields,status] of [
    [{issuetype:{id:'не-id'}},400],
    [{issuetype:{id:missing}},404],
    [{priority:{id:missing}},404],
    [{assignee:{accountId:missing}},404],
  ] as const) await rejected(await f.jira(2,'/issue',write.authorization,'POST',{
    fields:{project:{key:'SHIP'},summary:'Проверка связанного справочника',...fields},
  }),status,status===400?'INVALID_INPUT':'NOT_FOUND');
  await rejected(await f.jira(2,path+'/transitions',write.authorization,'POST',{transition:{id:missing}}),404,'NOT_FOUND');
});

test('Jira transitions and v2/v3 comments use permissions and native history (developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-comments/)',async t=>{
  const f = await fixture(t);
  const write = await f.token(f.member,'write');
  const read = await f.token(f.member,'read');
  const viewer = await f.token(f.viewer,'write');
  const issue = await response<{id:string;key:string}>(await f.request(f.admin,f.list,'POST',{title:'Заявка на закупку'}),201);
  const path = '/issue/'+issue.key;
  const {rows:[workflow]} = await f.db.pool.query<{live:WorkflowScheme}>('SELECT live FROM workflow_schemes WHERE project_id=$1',[f.main.id]);
  for (const flow of workflow!.live.workflows)
    for (const edge of flow.transitions) edge.name = 'Провести: '+edge.name;
  await f.db.pool.query('UPDATE workflow_schemes SET live=$2 WHERE project_id=$1',[f.main.id,workflow!.live]);
  const transitions = await response<{transitions:{id:string;name:string;to:{id:string}}[]}>(await f.jira(3,path+'/transitions',write.authorization),200);
  assert.ok(transitions.transitions.length > 0);
  assert.ok(transitions.transitions.every(transition=>transition.name.startsWith('Провести: ')));
  const transition = {id:transitions.transitions[0]!.id};
  await response(await f.jira(3,path+'/transitions',viewer.authorization,'POST',{transition}),403);
  await response(await f.jira(3,path+'/transitions',write.authorization,'POST',{transition:{id:'garbage'}}),400);
  await response(await f.jira(3,path+'/transitions',write.authorization,'POST',{transition}),204);
  const changed = await response<Issue>(await f.jira(2,path,read.authorization),200);
  assert.equal((changed.fields.status as {id:string}).id,transitions.transitions[0]!.to.id);
  await response(await f.jira(2,path+'/comment',read.authorization,'POST',{body:'Чтение'}),403);
  await response(await f.jira(3,path+'/comment',write.authorization,'POST',{body:{...doc,version:2}}),400);
  const added = await response<{id:string;body:string;version:number}>(await f.jira(2,path+'/comment',write.authorization,'POST',{body:'*Смена поставщика*'}),201);
  assert.equal(added.body,'*Смена поставщика*');
  const comment = path+'/comment/'+added.id;
  assert.deepEqual((await response<{body:unknown}>(await f.jira(3,comment,read.authorization),200)).body,doc);
  const edited = await response<{body:unknown;version:number}>(await f.jira(3,comment,write.authorization,'PUT',{body:doc,version:added.version}),200);
  await response(await f.jira(2,comment,write.authorization,'PUT',{body:'Обновили описание',version:edited.version}),200);
  await response(await f.jira(2,comment,write.authorization,'PUT',{body:'Устаревшая форма',version:edited.version}),409);
  assert.equal((await response<{total:number}>(await f.jira(3,path+'/comment',read.authorization),200)).total,1);
  await response(await f.jira(3,path+'/comment/bad',read.authorization),400);
  await response(await f.jira(2,comment,viewer.authorization,'DELETE'),403);
  await response(await f.jira(2,comment,write.authorization,'DELETE'),204);
  assert.deepEqual(await response(await f.jira(2,comment,read.authorization),404),
    await response(await f.jira(2,path+'/comment/'+randomUUID(),read.authorization),404));
  const {rows} = await f.db.pool.query<{field:string}>('SELECT field FROM issue_history WHERE issue_id=$1',[issue.id]);
  assert.ok(rows.some(row=>row.field==='statusId'));
  assert.ok(rows.some(row=>row.field==='commentBody.'+added.id));
});

test('Jira issue writes reject a concurrent replacement of the revision and keep native results',async t=>{
  const f = await fixture(t);
  const write = await f.token(f.admin,'write');
  const read = await f.token(f.viewer,'read');
  const fields = {project:{key:f.main.key},summary:'Запрос на возврат',description:'h2. Исходный текст'};
  await response(await f.jira(2,'/issue',read.authorization,'POST',{fields}),403);
  await response(await f.jira(2,'/issue',write.authorization,'POST',{fields:{...fields,project:{id:'garbage'}}}),400);
  const created = await response<{id:string;key:string}>(await f.jira(2,'/issue',write.authorization,'POST',{fields}),201);
  const path = '/issue/'+created.id;
  const original = await f.jira(3,path,write.authorization);
  const revision = original.headers.get('etag')!;
  assert.ok(revision);
  assert.deepEqual((await response<Issue>(original,200)).fields.description,{
    type:'doc',version:1,content:[{type:'heading',attrs:{level:2},content:[{type:'text',text:'Исходный текст'}]}],
  });
  const blocker = await f.db.pool.connect();
  let pending:Promise<Response>|undefined;
  try {
    await blocker.query('BEGIN');
    const {rows:[owner]} = await blocker.query<{pid:number}>('SELECT pg_backend_pid() AS pid');
    await blocker.query("UPDATE issues SET title='Обновлено в другой сессии',updated_at=clock_timestamp() WHERE id=$1",[created.id]);
    pending = f.jira(3,path,write.authorization,'PUT',{fields:{summary:'Новый текст формы'}},{'If-Match':revision});
    const deadline = performance.now()+3000;
    let waiting = false;
    while (performance.now()<deadline) {
      const {rowCount} = await f.db.pool.query(`SELECT 1 FROM pg_stat_activity
        WHERE datname=current_database() AND $1::int=ANY(pg_blocking_pids(pid))`,[owner!.pid]);
      if (rowCount) {waiting=true;break;}
      await new Promise(resolve=>setTimeout(resolve,20));
    }
    assert.ok(waiting,'The editor attempts to acquire the row lock');
    await blocker.query('COMMIT');
    await response(await pending,409);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
    await pending?.catch(()=>{});
  }
  const changed = await f.jira(3,path,write.authorization);
  const current = changed.headers.get('etag')!;
  assert.equal((await response<Issue>(changed,200)).fields.summary,'Обновлено в другой сессии');
  await response(await f.jira(3,path,write.authorization,'PUT',{fields:{summary:'Новый текст формы'}},{'If-Match':current}),204);
  await response(await f.jira(3,path,write.authorization,'DELETE',undefined,{'If-Match':current}),409);
  await response(await f.jira(3,path,read.authorization,'DELETE'),403);
  const options = await response<IssueOptions>(await f.request(f.admin,f.options),200);
  const childType = options.types.find(type=>type.subtask);
  assert.ok(childType);
  const child = await response<{id:string}>(await f.request(f.admin,f.list,'POST',{
    title:'Согласовать возврат с получателем',typeId:childType.id,parentId:created.id,
  }),201);
  const childPath = '/issue/'+child.id;
  await response(await f.jira(3,path+'?deleteSubtasks=false',write.authorization,'DELETE'),400);
  await response(await f.jira(3,childPath,write.authorization),200);
  await response(await f.jira(3,path+'?deleteSubtasks=true',write.authorization,'DELETE'),204);
  await response(await f.jira(3,path,write.authorization),404);
  await response(await f.jira(3,childPath,write.authorization),404);
});

test('Jira REST 2/3 requires consent to delete subtasks with their parent',async t=>{
  const f = await fixture(t);
  const write = await f.token(f.admin,'write');
  const options = await response<IssueOptions>(await f.request(f.admin,f.options),200);
  const subtask = options.types.find(type=>type.subtask);
  assert.ok(subtask);
  for (const version of [2,3]) {
    const parent = await response<{id:string;key:string}>(await f.request(f.admin,f.list,'POST',{
      title:'Подготовить поставку',
    }),201);
    const child = await response<{id:string}>(await f.request(f.admin,f.list,'POST',{
      title:'Проверить накладную',typeId:subtask.id,parentId:parent.id,
    }),201);
    const parentPath = '/issue/'+parent.id;
    const paths = [parentPath,'/issue/'+child.id];
    for (const query of ['','?deleteSubtasks=false']) {
      const body = await response<{error:{message:string}}>(await f.jira(version,parentPath+query,write.authorization,'DELETE'),400);
      assert.match(body.error.message,/deleteSubtasks=true/);
      for (const path of paths) await response(await f.jira(version,path,write.authorization),200);
    }
    await response(await f.jira(version,parentPath+'?deleteSubtasks=garbage',write.authorization,'DELETE'),400);
    await response(await f.jira(version,parentPath+'?deleteSubtasks=true',write.authorization,'DELETE'),204);
    for (const path of paths) await response(await f.jira(version,path,write.authorization),404);

    const leaf = await response<{key:string}>(await f.request(f.admin,f.list,'POST',{title:'Сверить акт'}),201);
    await response(await f.jira(version,'/issue/'+leaf.key+'?deleteSubtasks=false',write.authorization,'DELETE'),204);
  }
});

test('Jira delete checks subtasks created while the hierarchy lock is held',async t=>{
  const f = await fixture(t);
  const write = await f.token(f.admin,'write');
  const options = await response<IssueOptions>(await f.request(f.admin,f.options),200);
  const subtask = options.types.find(type=>type.subtask);
  assert.ok(subtask);
  const actor = await f.app.get(AccessService).authenticate(f.admin.cookie);
  assert.ok(actor);
  const parent = await response<{id:string}>(await f.request(f.admin,f.list,'POST',{title:'Собрать заявку'}),201);
  let release!: () => void;
  const commit = new Promise<void>(resolve=>{release=resolve;});
  let markLocked!: (pid:number) => void;
  const locked = new Promise<number>(resolve=>{markLocked=resolve;});
  const creation = f.db.transaction(async tx=>{
    const child = await f.app.get(Issues).createInTransaction(tx,actor,f.main.id,{
      title:'Подписать комплект документов',typeId:subtask.id,parentId:parent.id,
    });
    const {rows:[owner]} = await tx.client.query<{pid:number}>('SELECT pg_backend_pid() AS pid');
    markLocked(owner!.pid);
    await commit;
    return child.id;
  });
  let deletion: Promise<Response>|undefined;
  try {
    const owner = await Promise.race([locked,creation.then(()=>{throw Error('Subtask committed before the lock check');})]);
    deletion = f.jira(3,'/issue/'+parent.id,write.authorization,'DELETE');
    await until(async ()=>{
      const {rowCount} = await f.db.pool.query(`SELECT 1 FROM pg_stat_activity
        WHERE datname=current_database() AND $1::int=ANY(pg_blocking_pids(pid))`,[owner]);
      return rowCount ? true : undefined;
    },'The Jira deletion waits for the hierarchy lock');
    release();
    const childId = await creation;
    await response(await deletion,400);
    for (const id of [parent.id,childId])
      await response(await f.jira(3,'/issue/'+id,write.authorization),200);
  } finally {
    release();
    await creation.catch(()=>{});
    await deletion?.catch(()=>{});
  }
});

test('Jira v3 writes valid rich documents beyond the generic JSON body limit',async t=>{
  const f = await fixture(t);
  const write = await f.token(f.member,'write');
  const description = {
    type:'doc',version:1,content:Array.from({length:400},(_,index)=>({
      type:'paragraph',content:[{
        type:'text',text:'Приложение '+(index+1),
        marks:[{type:'link',attrs:{href:'https://docs.example.test/specification/'+
          'procurement/'.repeat(18)+String(index+1)}}],
      }],
    })),
  };
  const body = {fields:{project:{key:f.main.key},summary:'Пакет согласований',description}};
  assert.ok(Buffer.byteLength(JSON.stringify(body))>100*1024);
  const created = await response<{id:string}>(await f.jira(3,'/issue',write.authorization,'POST',body),201);
  const issue = await response<Issue>(await f.jira(3,'/issue/'+created.id+'?fields=description',write.authorization),200);
  assert.deepEqual(issue.fields.description,description);
});
