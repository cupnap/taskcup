import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {CustomFieldDefinition, Issue, RichDocument} from '@taskcup/shared';
import {oauthFixture, type Tokens} from './fixtures/oauth';
import {issueFixture, rejected, response} from './issues-fixture';

const rest = '/../rest/api/3';
const agile = '/../rest/agile/1.0';
const document = (value:string):RichDocument => ({
  type:'doc',version:1,content:[{type:'paragraph',content:[{type:'text',text:value,marks:[{type:'strong'}]}]}],
});
type RestComments = {
  startAt:number;maxResults:number;total:number;comments:{id:string;self:string;body:RichDocument}[];nextCursor?:string|null;
};
type IssueView = {id:string;key:string;fields:Record<string,unknown>;names?:Record<string,string>;schema?:Record<string,unknown>};

test('Jira v3 issue embeds a bounded page of visible comments (developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-issue-issueidorkey-get)',async t=>{
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Подготовить акт повторной приёмки'}),201);
  const route = rest+'/issue/'+issue.key;
  const privateBody = document('Удержание по внутреннему договору 87-А');
  const restricted = await response<{id:string}>(await f.request(f.member,route+'/comment','POST',{
    body:privateBody,visibility:{type:'role',identifier:'member'},
  }),201);
  await f.db.pool.query(`INSERT INTO issue_comments(issue_id,author_id,body,created_at)
    SELECT $1,$2,'Согласование накладной № '||n,clock_timestamp()+n*interval '1 minute'
    FROM generate_series(1,52) n`,[issue.id,f.member.id]);
  const list = await response<RestComments>(await f.request(f.viewer,route+'/comment'),200);
  const visible = await response<IssueView>(await f.request(f.viewer,route+'?fields=comment&expand=names,schema'),200);
  const embedded = visible.fields.comment as RestComments;
  assert.ok(embedded,'The issue fields contain the requested comment page');
  assert.deepEqual(Object.keys(visible.fields),['comment']);
  assert.deepEqual(visible.names,{comment:'Comment'});
  assert.deepEqual(visible.schema,{comment:{type:'array',system:'comment'}});
  assert.equal(embedded.startAt,0);
  assert.equal(embedded.total,52);
  assert.equal(embedded.comments.length,embedded.maxResults);
  assert.deepEqual(embedded.comments,list.comments);
  assert.ok(!JSON.stringify(visible).includes('Удержание'));
  const next = await response<RestComments>(await f.request(f.viewer,route+'/comment?startAt='+embedded.maxResults),200);
  assert.equal(next.total,52);
  assert.equal(next.comments.length,52-embedded.comments.length);
  assert.ok(next.comments.every(({id})=>!embedded.comments.some(comment=>comment.id===id)));
  const allowed = await response<IssueView>(await f.request(f.member,route+'?fields=comment'),200);
  const ownPage = allowed.fields.comment as RestComments;
  assert.equal(ownPage.total,53);
  assert.deepEqual(ownPage.comments[0]?.body,privateBody);
  assert.equal(ownPage.comments[0]?.id,restricted.id);
  const excluded = await response<IssueView>(await f.request(f.viewer,route+'?fields=*all,-comment&expand=names'),200);
  assert.equal(excluded.fields.comment,undefined);
  assert.equal(excluded.names?.comment,undefined);
  await rejected(await f.request(f.viewer,route+'?fields=comment!'),400,'INVALID_INPUT');
  assert.deepEqual(await response(await f.request(f.outsider,route+'?fields=comment'),404),
    await response(await f.request(f.outsider,rest+'/issue/SHIP-999999?fields=comment'),404));
});

test('versioned REST and Agile routes honor delegated read and write scopes',async t=>{
  const f = await oauthFixture(t);
  await f.db.pool.query("UPDATE oauth_clients SET scopes=array_append(scopes,'write') WHERE id=$1",[f.clientId]);
  async function bearer(scope:string) {
    const params = {...f.params,scope,resource:'http://taskcup.test/api'};
    const {review_token} = await response<{review_token:string}>(await f.request(f.member,'/oauth/consent?'+new URLSearchParams(params)),200);
    const approval = await response<{url:string}>(await f.request(f.member,'/oauth/consent','POST',{
      ...params,review_token,allow:true,
    }),200);
    const code = new URL(approval.url).searchParams.get('code')!;
    const token = await response<Tokens>(await f.exchange(code,{resource:params.resource}),200);
    return (path:string,method='GET',body?:unknown)=>fetch(new URL(path,f.base),{
      method,headers:{authorization:'Bearer '+token.access_token,'content-type':'application/json'},
      body:body===undefined ? undefined : JSON.stringify(body),
    });
  }
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Опись партии из Добрича'}),201);
  const route = '/rest/api/3/issue/'+issue.key;
  const reader = await bearer('read');
  const issueCopy = await response<IssueView>(await reader(route+'?fields=summary'),200);
  assert.deepEqual(issueCopy.fields,{summary:issue.title});
  for (const resource of ['comment','worklog']) await response(await reader(route+'/'+resource),200);
  await response(await reader('/rest/api/3/mypermissions?permissions=BROWSE_PROJECTS&issueKey='+issue.key),200);
  const found = await response<{issues:IssueView[]}>(await reader('/rest/api/3/issue/bulkfetch','POST',{
    fields:['summary'],issueIdsOrKeys:[issueCopy.id],
  }),200);
  assert.deepEqual(found.issues.map(({key})=>key),[issue.key]);
  await response(await reader('/rest/agile/1.0/board?projectKeyOrId=SHIP'),200);
  const mutations = [
    {path:route,method:'PUT',body:{fields:{summary:'Ведомость партии Д-800'}},status:204},
    {path:route+'/comment',method:'POST',body:{body:document('Принял кладовщик второй смены')},status:201},
    {path:route+'/worklog',method:'POST',body:{started:'2026-11-28T10:00:00.000Z',timeSpentSeconds:60},status:201},
    {path:'/rest/api/3/issue/bulk',method:'POST',body:{issueUpdates:[{fields:{project:{key:'SHIP'},summary:'Тара для партии Д-800'}}]},status:201},
  ];
  for (const {path,method,body} of mutations) await rejected(await reader(path,method,body),403,'FORBIDDEN');
  const writer = await bearer('read write');
  for (const {path,method,body,status} of mutations) await response(await writer(path,method,body),status);
  assert.deepEqual((await response<IssueView>(await reader(route+'?fields=summary'),200)).fields,{summary:'Ведомость партии Д-800'});
});

test('guest assignment scopes REST and Agile reads and blocks writes without project permission',async t=>{
  const f = await issueFixture(t);
  const other = await f.project('PORT');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[other.id,f.viewer.id]);
  const visible = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Открытый реестр грузов'}),201);
  const hidden = await response<Issue>(await f.request(f.admin,'/projects/'+other.id+'/issues','POST',{title:'Бюджет паромной линии'}),201);
  const issue = rest+'/issue/';
  const stale = await response<IssueView>(await f.request(f.viewer,issue+hidden.key),200);
  await response(await f.request(f.admin,'/admin/policies/guests/'+f.viewer.id,'PUT',{projectId:f.main.id}),200);
  const path = issue+visible.key;
  const allowed = await response<IssueView>(await f.request(f.viewer,path+'?fields=summary'),200);
  assert.deepEqual(allowed.fields,{summary:visible.title});
  for (const tail of ['', '/comment','/worklog']) assert.deepEqual(
    await response(await f.request(f.viewer,issue+stale.id+tail),404),
    await response(await f.request(f.viewer,issue+'9999999999'+tail),404),
  );
  const bulk = await response<{issues:IssueView[];issueErrors:unknown[]}>(await f.request(f.viewer,issue+'bulkfetch','POST',{
    fields:['summary'],issueIdsOrKeys:[allowed.id,stale.id,'9999999999'],
  }),200);
  assert.deepEqual(bulk.issues.map(({id})=>id),[allowed.id]);
  assert.equal(bulk.issueErrors.length,2);
  const ownProject = await response<{id:string}>(await f.request(f.viewer,rest+'/project/SHIP'),200);
  const boards = await response<{values:{location?:{projectId?:string}}[]}>(await f.request(f.viewer,agile+'/board'),200);
  assert.ok(boards.values.length);
  assert.ok(boards.values.every(board=>board.location?.projectId===ownProject.id));
  await rejected(await f.request(f.viewer,path,'PUT',{fields:{summary:'Изменение от гостя'}}),403,'FORBIDDEN');
});

test('Jira v3 hides configured ADF values and their names in both issue and bulk reads',async t=>{
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const fields = '/projects/'+f.main.id+'/custom-fields';
  const label = 'Условия закрытой поставки';
  const field = await response<CustomFieldDefinition>(await f.request(f.admin,fields,'POST',{name:label,kind:'textarea'}),201);
  const key = 'customfield_'+field.id;
  const secret = 'Допуск по закрытому договору с перевозчиком А-452';
  const description = document('План погрузки и открытые контакты диспетчера');
  const body = {fields:{project:{key:'SHIP'},summary:'Проверить температурные условия',description,[key]:document(secret)}};
  const route = rest+'/issue';
  const {id} = await response<IssueView>(await f.request(f.member,route,'POST',body),201);
  const selected = ['description',key];
  const expand = ['names','schema'];
  const read = () => f.request(f.viewer,route+'/'+id+'?'+new URLSearchParams({fields:selected.join(','),expand:expand.join(',')}));
  const bulk = () => f.request(f.viewer,route+'/bulkfetch','POST',{issueIdsOrKeys:[id],fields:selected,expand});
  async function check(visible:boolean) {
    const card = await response<IssueView>(await read(),200);
    const batch = await response<{issues:IssueView[]}>(await bulk(),200);
    assert.deepEqual(batch.issues,[card]);
    assert.deepEqual(card.fields,visible ? {description,[key]:document(secret)} : {description});
    assert.equal(card.names?.[key],visible ? label : undefined);
    assert.equal(Object.hasOwn(card.schema ?? {},key),visible);
    assert.equal(JSON.stringify(card).includes(secret),visible);
  }
  await check(true);
  const metadata = await response<{id:string}>(await f.request(f.admin,'/custom-fields/configurations','POST',{
    name:'Закрытый редактор договоров',rules:[{fieldId:field.id,hidden:true}],
  }),201);
  const scheme = await response<{id:string}>(await f.request(f.admin,'/custom-fields/schemes','POST',{
    name:'Поставки по закрытым договорам',defaultConfigurationId:metadata.id,
  }),201);
  await response(await f.request(f.admin,fields+'/scheme','PUT',{schemeId:scheme.id}),200);
  await check(false);
  await response(await f.request(f.admin,fields+'/scheme','PUT',{schemeId:null}),200);
  await check(true);
});
