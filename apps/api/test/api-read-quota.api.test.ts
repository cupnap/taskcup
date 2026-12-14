import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import {until} from './fixtures/webhooks';
import type {IssueTestUser} from './issues-fixture';
import {issueFixture, rejected, response} from './issues-fixture';

const capacity=100_000;
const policyPath='/admin/api-limits';

async function quotaFixture(t:TestContext) {
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const credential=async (user:IssueTestUser,scopes:string[])=>{
    const token=await response<{id:string;secret:string}>(await f.request(user,'/profile/tokens','POST',{
      name:'Выгрузка реестра отгрузок',scopes,
    }),201);
    const {rows:[owner]}=await f.db.pool.query<{email:string}>('SELECT email FROM users WHERE id=$1',[user.id]);
    return {...token,userId:user.id,headers:{authorization:'Bearer '+token.secret},
      basic:{authorization:'Basic '+Buffer.from(owner!.email+':'+token.secret).toString('base64')}};
  };
  const policy=async (pointsPerHour=capacity)=>{
    const {version}=await response<{version:number}>(await f.request(f.admin,policyPath),200);
    await response(await f.request(f.admin,policyPath,'PUT',{version,pointsPerHour}),200);
  };
  const credits=async (credential:{userId:string;id:string})=>{
    const {rows:[balance]}=await f.db.pool.query<{credit:number}>(`SELECT credit FROM api_limit_counters
      WHERE kind='quota' AND subject=ANY($1::text[]) ORDER BY subject LIMIT 1`,
      [['account/'+credential.userId,'token/'+credential.id]]);
    return balance?.credit ?? capacity;
  };
  return {...f,credential,policy,credits};
}

test('CSV rows, JQL identifiers and ID-keyed results consume quota proportional to the actual HTTP result',async t=>{
  const f=await quotaFixture(t);
  const reader=await f.credential(f.member,['read']);
  const admin=await f.credential(f.admin,['system:admin']);
  const issueIds:string[]=[];
  for (let i=1;i<=60;i++) {
    const result=await response<{id:string;key:string}>(await f.request(f.member,f.list,'POST',{
      title:`Накладная № ${i}, "Логистика Севера"`,
    }),201);
    issueIds.push(result.id);
  }
  for (let i=61;i<=72;i++) {
    const {id}=await response<{id:string}>(await f.request(f.member,f.list,'POST',{title:'Старая накладная № '+i}),201);
    await f.db.pool.query('UPDATE issues SET archived_at=clock_timestamp() WHERE id=$1',[id]);
  }
  const q='project = SHIP';
  const properties='/issues/SHIP-1/properties/';
  const cargo=Object.fromEntries(issueIds.map((id,index)=>[id,{name:'Партия груза '+index,pallets:3+index%4}]));
  await response(await f.request(f.member,properties+'empty-cargo','PUT',{}),201);
  await response(await f.request(f.member,properties+'cargo-by-issue','PUT',cargo),201);
  const queryCsv='/query/export?'+new URLSearchParams({q,columns:'key,title'});
  const archivedCsv='/projects/'+f.main.id+'/issue-ops/archive/export';
  const match=async (jql:string)=>(await response<{matches:{matchedIssues:string[]}[]}>(await fetch(f.base+'/query/jql/match',{
    method:'POST',headers:{...reader.headers,'content-type':'application/json'},
    body:JSON.stringify({jqls:[jql],issueIds}),
  }),200)).matches[0]!.matchedIssues;
  await f.policy();
  const csvCases=[
    {url:queryCsv,token:reader,rows:60}, {url:archivedCsv,token:reader,rows:12}, {url:'/users/export',token:admin,rows:4},
  ];
  for (const {url,token,rows} of csvCases) await t.test(url,async ()=>{
    const before=await f.credits(token);
    const result=await fetch(f.base+url,{headers:token.headers});
    const body=await result.text();
    assert.equal(result.status,200,body);
    assert.match(result.headers.get('content-type') ?? '',/^text\/csv/);
    assert.equal(body.trimEnd().split('\r\n').length-1,rows,body);
    const spent=before-await f.credits(token);
    assert.ok(spent>=rows+2,`${rows} CSV data rows cost ${spent} points`);
  });
  await t.test('a match of 60 ids costs 60 more than an empty match on the same ids',async ()=>{
    const before=await f.credits(reader);
    assert.deepEqual(await match('key = SHIP-999'),[]);
    const afterEmpty=await f.credits(reader);
    const matched=await match(q);
    assert.deepEqual(new Set(matched),new Set(issueIds));
    assert.equal(afterEmpty-await f.credits(reader)-(before-afterEmpty),60);
  });
  await t.test('an ID-keyed dictionary costs one point per returned record',async ()=>{
    const read=async (key:string)=>(await response<{value:unknown}>(await fetch(f.base+properties+key,{headers:reader.headers}),200)).value;
    const before=await f.credits(reader);
    assert.deepEqual(await read('empty-cargo'),{});
    const afterEmpty=await f.credits(reader);
    assert.deepEqual(await read('cargo-by-issue'),cargo);
    assert.equal(afterEmpty-await f.credits(reader)-(before-afterEmpty),60);
  });
  await t.test('HEAD costs what GET costs for the same search and exports',async ()=>{
    const cost=async (method:string,url:string,token:{userId:string;id:string;headers:Record<string,string>})=>{
      const before=await f.credits(token);
      const result=await fetch(f.base+url,{method,headers:token.headers});
      const body=await result.text();
      assert.equal(result.status,200,body);
      if (method==='HEAD') assert.equal(body,'');
      return before-await f.credits(token);
    };
    const reads=[
      {url:'/query/search?'+new URLSearchParams({q,limit:'60'}),token:reader},
      ...csvCases.map(({url,token})=>({url,token})),
    ];
    for (const {url,token} of reads) assert.equal(await cost('HEAD',url,token),await cost('GET',url,token),url);
  });
  await t.test('over-budget exports return the rate-limit error before sending CSV',async ()=>{
    await f.policy(10);
    const res=await fetch(f.base+queryCsv,{headers:reader.headers});
    assert.match(res.headers.get('content-type') ?? '',/^application\/json/);
    await rejected(res,429,'RATE_LIMITED');
  });
});

test('a staged TQL export rereads visibility after waiting for quota',async t=>{
  for (const revoke of ['project access','saved filter access']) await t.test(revoke,async run=>{
    const f=await quotaFixture(run);
    const reader=await f.credential(f.member,['read']);
    await response(await f.request(f.member,'/profile','PATCH',{language:'ru'}),200);
    for (const title of ['Секрет о маршруте перевозки','Секрет о месте выдачи'])
      await response(await f.request(f.member,f.list,'POST',{title}),201);
    const query=new URLSearchParams({columns:'title'});
    const filter=revoke==='saved filter access' ? await response<{id:string}>(await f.request(f.admin,'/query/filters','POST',{
      name:'Фильтр доступа к маршрутам',q:'project = SHIP',share:{kind:'project',id:f.main.id},
    }),201) : undefined;
    if (filter) query.set('filterId',filter.id);
    await f.policy(3);
    const original=f.db.pool.query;
    let charged=false;
    f.db.pool.query=function (this:typeof f.db.pool,...args:unknown[]) {
      const result:unknown=Reflect.apply(original,this,args);
      if (typeof args[0]!=='string' || !args[0].includes('api_limit_admit') ||
        !Array.isArray(args[1]) || args[1][8]!==true) return result;
      return Promise.resolve(result).then(value=>{charged=true;return value;});
    } as typeof original;
    try {
      const exportRequest=fetch(f.base+'/query/export?'+query,{headers:reader.headers});
      await until(()=>charged || undefined,'the staged export did not reach quota admission');
      if (filter) {
        await response(await f.request(f.admin,'/query/filters/'+filter.id,'PATCH',{share:{kind:'private'}}),200);
        const hidden=await exportRequest;
        assert.equal(hidden.status,404);
        const hiddenBody=await hidden.json();
        await f.policy();
        const missing=await fetch(f.base+'/query/export?'+new URLSearchParams({columns:'title',filterId:reader.id}),{
          headers:reader.headers,
        });
        assert.equal(missing.status,404);
        assert.deepEqual(hiddenBody,await missing.json());
      } else {
        await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[f.main.id,f.member.id]);
        const result=await exportRequest;
        const csv=await result.text();
        assert.equal(result.status,200,csv);
        assert.equal(csv.trim(),'Название');
        assert.equal(await f.credits(reader),1);
      }
    } finally {f.db.pool.query=original;}
  });
});

test('streamed BI CSV charges the visible rows of each page before it can send them',async t=>{
  const f=await quotaFixture(t);
  const admin=await f.credential(f.admin,['system:admin']);
  for (let offset=0;offset<205;offset+=50) await response(await f.request(f.admin,
    '/projects/'+f.main.id+'/issue-ops/bulk-create','POST',{
      titles:Array.from({length:Math.min(50,205-offset)},(_,index)=>'Возврат накладной '+(offset+index+1)),
    }),201);
  const {rows:[job]}=await f.db.pool.query<{id:string}>(`INSERT INTO observability_exports
    (owner_id,project_ids,scheduled_at,finished_at,state,row_count)
    VALUES($1,ARRAY[$2::uuid],now(),now(),'completed',205) RETURNING id`,[f.admin.id,f.main.id]);
  await f.db.pool.query(`INSERT INTO observability_export_issues(export_id,issue_id,source_project_id,csv_row)
    SELECT $1,id,project_id,'SHIP-'||number||',SHIP,'||title||E',,,,,,,,,,[]\\r\\n' FROM issues WHERE project_id=$2`,
    [job!.id,f.main.id]);
  const download=()=>fetch(f.base+'/admin/observability/exports/'+job!.id+'/download',{headers:admin.headers});
  await f.policy();
  const before=await f.credits(admin);
  const entire=await download();
  assert.equal(entire.status,200);
  assert.equal((await entire.text()).trimEnd().split('\r\n').length-1,205);
  assert.equal(before-await f.credits(admin),207);
  await f.policy(203);
  const partial=await download();
  assert.equal(partial.status,200);
  await assert.rejects(partial.text(),/terminated|aborted/i);
  assert.equal(await f.credits(admin),1);
  await f.policy(100);
  await rejected(await download(),429,'RATE_LIMITED');
});
