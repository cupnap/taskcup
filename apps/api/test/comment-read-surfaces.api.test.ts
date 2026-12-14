import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Dashboard, DashboardData, Issue, IssueComment, ViewsActivityEntry} from '@taskcup/shared';
import {issueFixture, response, type IssueTestUser} from './issues-fixture';

test('Closed comments leave dashboard widgets, project and personal activity, reports and search byte-identical for other readers', async t=>{
  const f=await issueFixture(t);
  const guest=await f.user('Гость транспортной компании');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')",[f.main.id,guest.id]);
  await f.db.pool.query('INSERT INTO policy_guests(user_id,project_id) VALUES($1,$2)',[guest.id,f.main.id]);
  await f.db.pool.query('UPDATE policy_settings SET anonymous=true');
  await f.db.pool.query(`UPDATE permission_rules r SET principals=array(SELECT DISTINCT unnest(principals||ARRAY['anyone']))
    FROM projects p WHERE p.id=$1 AND r.scheme_id=p.permission_scheme_id AND r.action IN ('project.view','issue.view')`,[f.main.id]);
  const {rows:[group]}=await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES('Договорной отдел') RETURNING id");
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)',[group!.id,f.admin.id]);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Согласовать договор перевозки'}),201);
  await f.db.pool.query("UPDATE issues SET created_at=now()-interval '2 days' WHERE id=$1",[issue.id]);
  const comments='/issues/'+issue.key+'/comments';
  const source={kind:'tql',q:'key = '+issue.key};
  const widget=(kind:string,config:object)=>({id:randomUUID(),column:0,kind,source,...config});
  const period={days:30,interval:'week'};
  const dashboard=await response<Dashboard>(await f.request(f.admin,'/dashboards','POST',{
    name:'Сводка перевозок',share:{kind:'all'},widgets:[
      widget('bubble',{days:30,sizeBy:'participants'}),widget('bubble',{days:30,sizeBy:'votes'}),
      widget('timeToFirstResponse',period),widget('activity',{pageSize:20}),widget('recentlyCreated',period),
      widget('resolutionTime',period),
    ],
  }),201);
  const project='/projects/'+f.main.id+'/views';
  const board='/dashboards/'+dashboard.id+'/data';
  const routes=[board,project+'/activity?limit=50',project+'/activity?limit=50&kind=commented',project+'/summary',
    '/views/activity?limit=50&personId='+f.admin.id,'/query/count?q='+encodeURIComponent(source.q+' AND comment IS NOT EMPTY'),
    '/query/search?q='+encodeURIComponent(source.q+' ORDER BY updated DESC')];
  const read=(who:IssueTestUser|undefined,path:string)=>who ? f.request(who,path) : fetch(f.base+path);
  async function snapshot(who?:IssueTestUser) {
    const result:Record<string,string>={};
    for (const route of routes) {
      const reply=await read(who,route);
      const body=await reply.text();
      assert.ok([200,401,403,404].includes(reply.status),route+' '+reply.status+' '+body);
      result[route]=reply.status+' '+body;
    }
    return result;
  }
  const readers=[f.viewer,f.member,guest,undefined];
  const before=await Promise.all(readers.map(snapshot));
  assert.match(before[0]![board]!,/^200 /);
  assert.match(before[1]![project+'/activity?limit=50']!,/^200 /);
  assert.match(before[3]![project+'/activity?limit=50']!,/^200 /);
  const comment=await response<IssueComment>(await f.request(f.admin,comments,'POST',{
    body:'Цена договора и согласование условий',visibility:{type:'group',id:group!.id},
  }),201);
  const after=await Promise.all(readers.map(snapshot));
  const changed=readers.flatMap((reader,index)=>routes
    .filter(route=>before[index]![route]!==after[index]![route])
    .map(route=>[reader?.id??'anonymous',route]));
  const allowed=await response<DashboardData>(await read(f.admin,board),200);
  assert.deepEqual(allowed.widgets[0]?.rows.map(row=>[row.comments,row.participants]),[[1,1]]);
  assert.equal(allowed.widgets[2]?.rows.some(row=>row.count===1 && Number(row.value)>0),true);
  for (const route of [project+'/activity?limit=50&kind=commented','/views/activity?limit=50&personId='+f.admin.id]) {
    const {items}=await response<{items:ViewsActivityEntry[]}>(await read(f.admin,route),200);
    assert.ok(items.some(item=>item.commentId===comment.id && item.person.id===f.admin.id));
  }
  assert.deepEqual(changed,[]);
});
