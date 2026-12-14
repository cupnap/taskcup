import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Issue, IssueOptions} from '@taskcup/shared';
import {issueFixture, rejected, response, type IssueTestUser} from './issues-fixture';

const v3 = '/../rest/api/3';
const start = '2026-11-28T10:00:00.000Z';
const role = {type:'role',identifier:'member'};
type Worklog = {id:string;updated:string;updateAuthor:{accountId:string};timeSpentSeconds:number};
type Sync = {worklogId:number;updatedTime:number;properties:{key:string;value:unknown}[]};

test('deleted worklog feed follows the moved issue and its current audience', async t => {
  const f = await issueFixture(t);
  const target = await f.project('PACK');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[target.id,f.outsider.id]);
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Сверить накладные на дублёры пломб'}),201);
  const endpoint = v3 + '/issue/' + issue.key + '/worklog';
  const add = async (visibility?:typeof role) =>
    (await response<Worklog>(await f.request(f.member,endpoint,'POST',{
      started:start,timeSpentSeconds:3600,visibility,
    }),201)).id;
  const open = await add();
  const restricted = await add(role);
  for (const id of [open,restricted]) {
    await response(await f.request(f.member,endpoint + '/' + id,'DELETE'),204);
  }
  await f.db.pool.query("UPDATE worklog_tombstones SET deleted_at=clock_timestamp()-interval '2 minutes' WHERE issue_id=$1",[issue.id]);
  const feed = async (actor:IssueTestUser) =>
    (await response<{values:Sync[]}>(await f.request(actor,v3 + '/worklog/deleted?since=0'),200))
      .values.map(({worklogId})=>worklogId).sort((left,right)=>left-right);
  assert.deepEqual(await feed(f.viewer),[Number(open)]);
  assert.deepEqual(await feed(f.member),[Number(open),Number(restricted)]);
  assert.deepEqual(await feed(f.outsider),[]);

  const options = await response<IssueOptions>(await f.request(f.admin,'/projects/' + target.id + '/issue-options'),200);
  const moved = await response<Issue>(await f.request(f.admin,'/issues/' + issue.key + '/move','POST',{
    projectId:target.id,typeId:options.types.find(type=>type.isDefault)!.id,
  }),200);
  assert.equal(moved.id,issue.id);
  assert.equal(moved.projectId,target.id);
  assert.deepEqual(await feed(f.viewer),[]);
  assert.deepEqual(await feed(f.member),[]);
  assert.deepEqual(await feed(f.outsider),[Number(open),Number(restricted)]);
  assert.deepEqual(await feed(f.admin),[Number(open)]);

  const level = await response<{id:string}>(await f.request(f.admin,'/projects/' + target.id + '/permission-levels','POST',{
    name:'Контроль допуска в терминал',principals:['role:admin'],
  }),201);
  await response(await f.request(f.admin,'/issues/' + moved.key + '/security','PUT',{levelId:level.id}),204);
  assert.deepEqual(await feed(f.outsider),[]);
  assert.deepEqual(await feed(f.admin),[Number(open)]);
  await rejected(await f.request(f.admin,v3 + '/worklog/deleted?since=1e3'),400,'INVALID_INPUT');
});

test('properties-only worklog PUT enters the updated feed with the current security and properties', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Сверка журнала дежурной смены'}),201);
  const endpoint = v3 + '/issue/' + issue.key + '/worklog';
  const created = await response<Worklog>(await f.request(f.member,endpoint,'POST',{
    started:start,timeSpentSeconds:1200,visibility:role,properties:[{key:'invoice',value:'На сверке'}],
  }),201);
  const id = endpoint + '/' + created.id;
  const {rows:[aged]} = await f.db.pool.query<{updated_at:Date}>(
    "UPDATE worklog_entries SET updated_at=clock_timestamp()-interval '2 minutes' WHERE rest_id=$1 RETURNING updated_at",[created.id],
  );
  const since = aged!.updated_at.valueOf();
  const feed = async (actor:IssueTestUser) =>
    (await response<{values:Sync[]}>(await f.request(actor,v3 + '/worklog/updated?since=' + since + '&expand=properties'),200)).values;
  const properties = [{key:'invoice',value:{checked:true,comment:'Подтверждено складом'}}];
  assert.deepEqual(await feed(f.member),[]);
  const hidden = await response(await f.request(f.viewer,id,'PUT',{properties}),404);
  assert.deepEqual(hidden,await response(await f.request(f.viewer,endpoint + '/' + randomUUID(),'PUT',{properties}),404));
  await rejected(await f.request(f.member,id,'PUT',{properties:[...properties,...properties]}),400,'INVALID_INPUT');

  const changed = await response<Worklog>(await f.request(f.member,id,'PUT',{properties}),200);
  assert.equal(changed.timeSpentSeconds,created.timeSpentSeconds);
  assert.equal(changed.updateAuthor.accountId,f.member.id);
  assert.ok(Date.parse(changed.updated) > since,'properties-only PUT must advance updated_at');
  assert.deepEqual(await feed(f.member),[],'the updated feed has a one-minute watermark');
  const {rows:[visible]} = await f.db.pool.query<{updated_at:Date}>(
    "UPDATE worklog_entries SET updated_at=updated_at-interval '61 seconds' WHERE rest_id=$1 RETURNING updated_at",[created.id],
  );
  assert.deepEqual(await feed(f.member),[{worklogId:Number(created.id),updatedTime:visible!.updated_at.valueOf(),properties}]);
  assert.deepEqual(await feed(f.viewer),[]);
  const level = await response<{id:string}>(await f.request(f.admin,'/projects/' + f.main.id + '/permission-levels','POST',{
    name:'Закрытая ведомость смены',principals:['role:admin'],
  }),201);
  await response(await f.request(f.admin,'/issues/' + issue.key + '/security','PUT',{levelId:level.id}),204);
  assert.deepEqual(await feed(f.member),[]);
  assert.deepEqual(await response(await f.request(f.member,v3 + '/worklog/list','POST',{ids:[created.id,9999999999]}),200),[]);
});

test('Jira updated worklog feed applies contextual issue grants and the worklog audience', async t => {
  const f = await issueFixture(t);
  const authored = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Сверка моей накладной'}),201);
  const other = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Сверка накладной другой смены'}),201);
  const add = async (issue:Issue,visibility?:typeof role) =>
    response<Worklog>(await f.request(f.member,v3+'/issue/'+issue.key+'/worklog','POST',{
      started:start,timeSpentSeconds:900,visibility,
    }),201);
  const [visible] = await Promise.all([add(authored,role),add(other)]);
  await f.db.pool.query(`UPDATE permission_rules SET principals=ARRAY['author']
    WHERE action='issue.view' AND scheme_id=(SELECT permission_scheme_id FROM projects WHERE id=$1)`,[f.main.id]);
  await f.db.pool.query("UPDATE worklog_entries SET updated_at=clock_timestamp()-interval '2 minutes'");
  const worklogs = async (actor:IssueTestUser) => (await response<{values:Sync[]}>(
    await f.request(actor,v3+'/worklog/updated?since=0'),200)).values.map(({worklogId})=>worklogId);
  assert.deepEqual(await worklogs(f.member),[Number(visible.id)]);
  assert.deepEqual(await worklogs(f.viewer),[]);
});
