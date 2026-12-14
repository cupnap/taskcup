import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue,Page,VcsDevelopment,VcsDevelopmentItem} from '@taskcup/shared';
import {issueFixture, rejected, response, type IssueTestUser} from './issues-fixture';

async function fixture(t: Parameters<typeof issueFixture>[0]) {
  const f = await issueFixture(t);
  async function issue(title:string) {
    return response<Issue>(await f.request(f.admin,f.list,'POST',{title}),201);
  }
  const visible = await issue('Подготовить сверку накладных за октябрь');
  const hidden = await issue('Закрытая претензия к перевозчику');
  const unrelated = await issue('Подрядчик подтвердил сроки');
  const level = await response<{id:string}>(await f.request(
    f.admin,'/projects/'+f.main.id+'/permission-levels','POST',{name:'Юридический отдел',principals:['role:admin']},
  ),201);
  await response(await f.request(f.admin,'/issues/'+hidden.key+'/security','PUT',{levelId:level.id}),204);

  const {rows:[repo]} = await f.db.pool.query<{id:string}>(`WITH connection AS (
    INSERT INTO vcs_connections(name,provider,base_url) VALUES('GitLab склада','gitlab','https://gitlab.example.test') RETURNING id
  ) INSERT INTO vcs_repositories(connection_id,external_id,name,path,url)
    SELECT id,'122','Северный склад','delivery/warehouse','https://gitlab.example.test/delivery/warehouse' FROM connection RETURNING id`);
  await f.db.pool.query('INSERT INTO vcs_repository_projects VALUES($1,$2)',[repo!.id,f.main.id]);
  for (const issue of [visible,hidden]) {
    await f.db.pool.query(`WITH seeded AS (
      INSERT INTO vcs_items(repository_id,kind,external_id,title,url,author,happened_at,observed_at,status,reviewers,deleted) VALUES
        ($1,'branch',$2 || '-накладные',$2 || '-накладные','https://gitlab.example.test/delivery/warehouse/-/tree/latest',NULL,NULL,now(),NULL,'[]',false),
        ($1,'branch',$2 || '-прошлая',$2 || '-прошлая','https://gitlab.example.test/delivery/warehouse/-/tree/deleted',NULL,NULL,now(),NULL,'[]',true),
        ($1,'commit',$2 || 'aabbccddeeff','Сверить накладные перед отправкой','https://gitlab.example.test/delivery/warehouse/-/commit/aabbccddeeff','Редактор Накладных','2026-10-30T18:12:42+03:00',now(),NULL,'[]',false),
        ($1,'request',$2 || '-8','Отправка отчёта','https://gitlab.example.test/delivery/warehouse/-/merge_requests/8',NULL,now(),now(),'draft','["Андрей Петров","Лилия Браун"]',false),
        ($1,'request',$2 || '-2','Включить сверку паролей','https://gitlab.example.test/delivery/warehouse/-/merge_requests/2',NULL,now(),now(),'merged','[]',false)
      RETURNING id,kind
    ) INSERT INTO vcs_issue_links(issue_id,item_id,kind,matched_project_id) SELECT $3,id,kind,$4 FROM seeded`,
    [repo!.id,issue.key,issue.id,f.main.id]);
  }
  return {...f,visible,hidden,unrelated,repositoryId:repo!.id};
}

function panel(f:Awaited<ReturnType<typeof fixture>>, who:IssueTestUser, key:string) {
  return f.request(who,'/issues/'+key+'/development');
}

test('Development panel shows linked branches, commits, reviewers and repository links only with issue visibility and vcs.view', async t => {
  const f = await fixture(t);
  type Result = {
    branches:{name:string}[];
    commits:{total:number;items:{message:string;author:string;createdAt:string}[]};
    pullRequests:{total:number;items:{status:string;reviewers:string[]}[]};
    createBranches:{name:string;url:string}[];
  };
  const dev = await response<Result>(await panel(f,f.member,f.visible.key),200);
  assert.deepEqual(dev.branches.map(b=>b.name),[f.visible.key+'-накладные']);
  assert.equal(dev.commits.total,1);
  assert.equal(dev.commits.items[0]?.author,'Редактор Накладных');
  assert.equal(dev.commits.items[0]?.createdAt,'2026-10-30T15:12:42.000Z');
  assert.equal(dev.pullRequests.total,2);
  assert.deepEqual(dev.pullRequests.items.find(item=>item.status==='draft')?.reviewers,['Андрей Петров','Лилия Браун']);
  assert.match(dev.createBranches[0]!.name,new RegExp('^'+f.visible.key+'-podgotovit-sverku'));
  assert.ok(dev.createBranches[0]!.url.startsWith('https://gitlab.example.test/delivery/warehouse/'));
  assert.deepEqual(await response(await panel(f,f.member,f.hidden.key),404),await response(await panel(f,f.member,'SHIP-99999'),404));
  assert.deepEqual(await response(await panel(f,f.outsider,f.visible.key),404),await response(await panel(f,f.outsider,'SHIP-99999'),404));
  await response(await panel(f,f.admin,f.hidden.key),200);
  await f.db.pool.query("UPDATE permission_rules SET principals=array_remove(principals,'role:viewer') WHERE action='vcs.view'");
  await response(await f.request(f.viewer,'/issues/'+f.visible.key),200);
  await rejected(await panel(f,f.viewer,f.visible.key),403,'FORBIDDEN');
  await rejected(await panel(f,f.member,'invalid-key'),400,'INVALID_INPUT');
});

test('Development previews count only readable source projects and continue the same keyset order for each kind', async t => {
  const f = await fixture(t);
  const source = await f.project('WHSE');
  await f.db.pool.query('INSERT INTO vcs_repository_projects VALUES($1,$2)',[f.repositoryId,source.id]);
  await f.db.pool.query(
    `WITH seeded AS (
       INSERT INTO vcs_items(repository_id,kind,external_id,title,happened_at,observed_at,status)
       SELECT $1,kind,n::text,'Накладная № '||n,
         CASE WHEN kind<>'branch' AND n<>21 THEN '2026-11-04T10:22:11.000123Z'::timestamptz END,
         now(),CASE WHEN kind='request' THEN 'open' END
       FROM unnest(ARRAY['branch','commit','request']) kind CROSS JOIN generate_series(1,23) n
       RETURNING id,kind,external_id
     ) INSERT INTO vcs_issue_links(issue_id,item_id,kind,matched_project_id)
     SELECT $2,id,kind,CASE WHEN external_id='23' THEN $3::uuid ELSE $4::uuid END FROM seeded`,
    [f.repositoryId,f.visible.id,source.id,f.main.id],
  );

  const dev = await response<VcsDevelopment>(await panel(f,f.member,f.visible.key),200);
  const admin = await response<VcsDevelopment>(await panel(f,f.admin,f.visible.key),200);
  assert.deepEqual([dev.branchTotal,dev.commits.total,dev.pullRequests.total],[23,23,24]);
  assert.deepEqual([admin.branchTotal,admin.commits.total,admin.pullRequests.total],[24,24,25]);
  for (const [kind,items,cursor] of [
    ['branch',dev.branches,dev.branchCursor],
    ['commit',dev.commits.items,dev.commits.nextCursor],
    ['request',dev.pullRequests.items,dev.pullRequests.nextCursor],
  ] as const) {
    const path = `/issues/${f.visible.key}/development/${kind}`;
    assert.equal(items.length,20);
    assert.ok(cursor);
    const all = await response<Page<VcsDevelopmentItem>>(await f.request(f.member,path+'?limit=100'),200);
    const rest = await response<Page<VcsDevelopmentItem>>(await f.request(f.member,path+'?cursor='+cursor),200);
    assert.deepEqual([...items,...rest.items],all.items);
    assert.equal(rest.nextCursor,null);
  }
});

test('Development TQL comparisons count linked records, guard every operator and keep unrelated OR conditions usable', async t => {
  const f = await fixture(t);
  async function matches(who:IssueTestUser,q:string) {
    const found = await response<{items:{key:string}[]}>(await f.request(who,'/query/search?'+new URLSearchParams({q})),200);
    return found.items.map(issue=>issue.key).sort();
  }
  const open = 'development[pullrequests].open';
  const total = 'development[pullrequests].all';
  const commits = 'development[commits].all';
  assert.deepEqual(await matches(f.admin,`${open} > 0 AND ${total} = 2 AND ${commits} >= 1`),[f.visible.key,f.hidden.key].sort());
  assert.deepEqual(await matches(f.member,`${open} > 0`),[f.visible.key]);
  assert.deepEqual(await matches(f.member,`${open} = 0`),[f.unrelated.key]);
  assert.deepEqual(await matches(f.member,`NOT ${open} > 0`),[f.unrelated.key]);
  await f.db.pool.query("UPDATE permission_rules SET principals=array_remove(principals,'role:viewer') WHERE action='vcs.view'");
  for (const q of [`${open} > 0`,`${open} = 0`,`${open} != 0`,`NOT ${open} = 0`])
    assert.deepEqual(await matches(f.viewer,q),[],q);
  assert.deepEqual(await matches(f.viewer,`${commits} > 0 OR key = ${f.unrelated.key}`),[f.unrelated.key]);
  await rejected(await f.request(f.member,'/query/search?'+new URLSearchParams({q:`${commits} > bob()`})),400,'TQL_INVALID');
});
