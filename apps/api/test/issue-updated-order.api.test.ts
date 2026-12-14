import {applyPreview} from './updated-order-migration-fixtures';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import {Pool} from 'pg';
import {createApp} from '../src/bootstrap';
import {AccessService,sessionCookie,tokenHash,visibleIssues} from '../src/core';
import {settleBackfills} from '../src/core/backfills';
import {compileTql} from '../src/modules/query/compiler';
import {seedPerfIssues} from '../src/seed-perf';
import {createTestServer} from './harness';
import {issueFixture,rejected,response} from './issues-fixture';
import {signPageCursor} from '../src/core/pagination';
import {requestSqlCapture} from './graph-sql-counter';

const compactIndex='jira_compat_compact_updated_order';

test('updated ordering survives an upgrade and tracks concurrent edits with a signed, precise cursor',async t=>{
  const secret=randomBytes(32).toString('hex');
  const key='ORDERS';
  const f=await createTestServer(async ()=>{
    const legacy=new Pool({connectionString:process.env.DATABASE_URL});
    try {
      const {id,ownerId}=await seedPerfIssues(legacy,key,7,{analyze:false});
      await legacy.query(`UPDATE issues SET updated_at='2025-01-02T13:14:15.123000Z'::timestamptz+number*interval '1 microsecond'
        WHERE project_id=$1`,[id]);
      await legacy.query("UPDATE issues SET archived_at=now() WHERE project_id=$1 AND number=7",[id]);
      await legacy.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 day')",[ownerId,tokenHash(secret)]);
    } finally {await legacy.end();}
    return createApp();
  },undefined,'3807',async pool=>applyPreview(pool,
    '3804_jira_compat_issue_updated_order_concurrent.sql','3806_jira_compat_compact_update_order.sql'));

  t.after(f.close);
  await settleBackfills(f.db.pool);
  const {rows:[layout]}=await f.db.pool.query(`SELECT
    to_regclass('jira_compat_issue_updated_order') IS NULL AS heap_can_use_hot,
    to_regclass($1) IS NULL AS projection_index_removed`,[compactIndex]);
  assert.deepEqual(layout,{heap_can_use_hot:true,projection_index_removed:true},'updated walks need no write-side timestamp index');
  const headers={cookie:sessionCookie+'='+secret,origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json'};
  const {secret:token}=await response<{secret:string}>(await fetch(f.base+'/profile/tokens',{
    method:'POST',headers,body:JSON.stringify({name:'Реестр отгрузок',scopes:['read']}),
  }),201);
  const path=new URL('/rest/api/3/search/jql',f.base);
  path.search=new URLSearchParams({jql:'project = ORDERS ORDER BY updated DESC',maxResults:'2',fields:'summary'}).toString();
  async function page(cursor?:string,legacy=false) {
    const request=new URL(path);
    if (legacy) request.pathname='/rest/api/2/search';
    if (cursor) request.searchParams.set('nextPageToken',cursor);
    const result=await response<{issues:{key:string}[];nextPageToken?:string;total?:number}>(await fetch(request,{
      headers:{authorization:'Bearer '+token},
    }),200);
    if (legacy) assert.equal(result.total,6);
    return {keys:result.issues.map(({key})=>key),cursor:result.nextPageToken};
  }
  const first=await page();
  assert.deepEqual(first.keys,['ORDERS-6','ORDERS-5']);
  assert.ok(first.cursor);
  const second=await page(first.cursor);
  assert.deepEqual(second.keys,['ORDERS-4','ORDERS-3']);
  assert.ok(second.cursor);
  assert.deepEqual(await page(second.cursor),{keys:['ORDERS-2','ORDERS-1'],cursor:undefined});
  const legacy=await page(undefined,true);
  assert.deepEqual(legacy.keys,first.keys);
  assert.ok(legacy.cursor);
  assert.deepEqual((await page(legacy.cursor,true)).keys,second.keys);

  const patch=fetch(f.base+'/issues/ORDERS-2',{method:'PATCH',headers,body:JSON.stringify({dueDate:'2028-04-04'})});
  await f.db.pool.query("UPDATE issues SET updated_at=clock_timestamp()+interval '1 day' WHERE number=1");
  await response(await patch,200);
  assert.deepEqual((await page()).keys,['ORDERS-1','ORDERS-2']);
});

test('updated pages read without a snapshot and ASC synchronization sees an edited issue at the end',async t=>{
  const capture=requestSqlCapture(request=>/query\/search|search\/jql|graphql/.test(request.url ?? ''));
  t.after(capture.restore);
  const f=await issueFixture(t,capture.makeApp);
  const keys:string[]=[];
  for (let i=1;i<=30;i++) keys.push((await response<{key:string}>(await f.request(f.member,f.list,'POST',{
    title:`Отгрузка № ${i} на склад «Северный»`,
  }),201)).key);
  const {secret}=await response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{
    name:'Сверка отгрузок',scopes:['read'],
  }),201);
  type Walk=(q:string,cursor?:string)=>Promise<{keys:string[];cursor?:string|null}>;
  const routes:Record<string,Walk>={
    native:async (q,cursor)=>{
      const body=await response<{items:{key:string}[];nextCursor:string|null}>(await f.request(f.member,
        '/query/search?'+new URLSearchParams({q,limit:'7',...(cursor && {cursor})})),200);
      return {keys:body.items.map(item=>item.key),cursor:body.nextCursor};
    },
    jira:async (q,cursor)=>{
      const url=new URL('/rest/api/3/search/jql',f.base);
      url.search=new URLSearchParams({jql:q,maxResults:'7',fields:'summary',...(cursor && {nextPageToken:cursor})}).toString();
      const body=await response<{issues:{key:string}[];nextPageToken?:string}>(await fetch(url,{headers:{authorization:'Bearer '+secret}}),200);
      return {keys:body.issues.map(issue=>issue.key),cursor:body.nextPageToken};
    },
    graphql:async (q,cursor)=>{
      const query='query($q:String!,$after:String){ issues(q:$q,first:7,after:$after) { nodes { key } pageInfo { endCursor } } }';
      const body=await response<{data:{issues:{nodes:{key:string}[];pageInfo:{endCursor:string|null}}}}>(await f.request(f.member,
        '/graphql','POST',{query,variables:{q,after:cursor ?? null}}),200);
      return {keys:body.data.issues.nodes.map(node=>node.key),cursor:body.data.issues.pageInfo.endCursor};
    },
  };
  for (const [route,read] of Object.entries(routes)) {
    await f.db.pool.query(`UPDATE issues SET updated_at=timestamptz '2020-03-01 09:00:00+03'+number*interval '1 minute'
      WHERE project_id=$1`,[f.main.id]);
    const q='project = SHIP ORDER BY updated ASC';
    const start=capture.count();
    let page=await read(q);
    const statements=capture.since(start);
    assert.ok(statements.includes('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'),route+' must read in a read-only transaction');
    assert.deepEqual(page.keys,keys.slice(0,7),route);
    assert.ok(page.cursor,route);
    const seen=[...page.keys];
    const cursors=new Set<string>();
    const edited=keys[10]!;
    if (route==='jira') {
      await f.db.pool.query('UPDATE issues SET updated_at=clock_timestamp() WHERE project_id=$1 AND number=11',[f.main.id]);
    } else {
      await response(await f.request(f.member,'/issues/'+edited,'PATCH',{
        title:`Перенесена отгрузка по согласованию с диспетчером (${route})`,
      }),200);
    }
    while (page.cursor) {
      assert.ok(!cursors.has(page.cursor) && cursors.size<5,route+' cursor must advance');
      cursors.add(page.cursor);
      page=await read(q,page.cursor);
      seen.push(...page.keys);
    }
    assert.deepEqual(seen,[...keys.filter(key=>key!==edited),edited],route);
  }
});

test('native, Jira, GraphQL and MCP resume all previous signed updated cursor formats',async t=>{
  const f=await issueFixture(t);
  for (let i=0;i<6;i++) await response(await f.request(f.member,f.list,'POST',{title:`Реестр №${i}`}),201);
  await f.db.pool.query(`UPDATE issues SET updated_at='2026-08-03T11:00:00Z'::timestamptz+
    number*interval '3 minutes' WHERE project_id=$1`,[f.main.id]);
  const q='project = SHIP ORDER BY updated DESC';
  const get=(cursor:string)=>f.request(f.member,'/query/search?'+new URLSearchParams({
    q,limit:'3',...(cursor&&{cursor}),
  })).then(result=>response<{items:{key:string}[];nextCursor:string}>(result,200));
  const {rows:[anchor]}=await f.db.pool.query<{updated:string;id:string}>(
    'SELECT updated_at::text AS updated,id::text FROM issues WHERE project_id=$1 AND number=4',[f.main.id]);
  // Sign the last row in the two-column wire format emitted before move history.
  const tuple=[anchor!.updated,anchor!.id];
  const {rows:[session]}=await f.db.pool.query<{id:string}>('SELECT id FROM sessions WHERE user_id=$1',[f.member.id]);
  const owner=f.member.id;
  const context=JSON.stringify(['tql',q,owner,session!.id,owner,session!.id,null,null,false]);
  const sort={keys:[{column:'sort0',direction:'desc'}],id:{column:'id',direction:'desc'}} as const;
  const access=f.app.get(AccessService);
  const actor={id:owner,sessionId:session!.id,sysadmin:false,guest:false};
  // Jira and GraphQL signed the projection-independent SQL context. Both old
  // builds used this same issue-heap form even when they read a compact page.
  const compatContext=compileTql(q,visibleIssues(access,actor),owner).pageSql!;
  const {secret}=await response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{
    name:'Загрузка сохранённого курсора',scopes:['read'],
  }),201);
  const mcpContext=JSON.stringify(['tql',q,owner,'',owner,'',null,null,false]);
  const tool='searchIssuesUsingTql';
  const protocol='2026-07-28';
  const headers={authorization:'Bearer '+secret};
  const {rows:[token]}=await f.db.pool.query<{id:string}>('SELECT id FROM api_tokens WHERE owner_id=$1',[owner]);
  const mcpToken=token!.id;
  const snapshotSort={keys:[{column:'position'}],id:{column:'snapshot'}} as const;
  const formats=['base','round4','round5'] as const;
  for (const format of formats) await t.test(format,async ()=>{
    const sign=(scope:string)=>signPageCursor(f.db,scope,
      format==='base' ? {keys:[{...sort.keys[0],nulls:'last'}],id:sort.id} : sort,
      format==='round4' ? [...tuple,'97:97:','1785754800'] : tuple,f.db.pool);
    const snapshot=async (readerSession:string,tokenId:string|undefined,count:boolean,query=q)=>
      's1_'+await signPageCursor(f.db,JSON.stringify([
        'tql-snapshot',query,owner,readerSession,tokenId,null,null,false,null,count,
      ]),snapshotSort,['3','80cdbd1f-6c8b-43c0-9c86-6a89593fb1b1'],f.db.pool);
    const native= format==='round5' ? await snapshot(session!.id,undefined,true) : await sign(context);
    const expected=['SHIP-3','SHIP-2','SHIP-1'];
    assert.deepEqual((await get(native)).items.map(({key})=>key),expected,format+' native');
    for (const enhanced of [false,true]) {
      const cursor=format==='round5' ? await snapshot('',mcpToken,!enhanced) : await sign(compatContext);
      const url=new URL(enhanced ? '/rest/api/3/search/jql' : '/rest/api/2/search',f.base);
      url.search=new URLSearchParams({jql:q,maxResults:'3',fields:'summary',nextPageToken:cursor}).toString();
      const jira=await response<{issues:{key:string}[]}>(await fetch(url,{headers}),200);
      assert.deepEqual(jira.issues.map(({key})=>key),expected,format+' Jira');
    }
    const graph=await response<{data:{issues:{nodes:{key:string}[]}}}>(await f.request(f.member,'/graphql','POST',{
      query:'query($q:String!,$after:String){issues(q:$q,first:3,after:$after){nodes{key}}}',
      variables:{q,after:format==='round5' ? await snapshot(session!.id,undefined,false) : await sign(compatContext)},
    }),200);
    assert.deepEqual(graph.data.issues.nodes.map(({key})=>key),expected,format+' GraphQL');
    const mcp=await response<{result:{structuredContent:{data:{items:{key:string}[]}}}}>(await fetch(new URL('/mcp?tools=all',f.base),{
      method:'POST',headers:{...headers,'content-type':'application/json',accept:'application/json, text/event-stream',
        'mcp-method':'tools/call','mcp-name':tool,'mcp-protocol-version':protocol},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:tool,arguments:{tql:q,limit:3,
        cursor:format==='round5' ? await snapshot('',mcpToken,true) : await sign(mcpContext)},
        _meta:{'io.modelcontextprotocol/protocolVersion':protocol,'io.modelcontextprotocol/clientCapabilities':{}}}}),
    }),200);
    assert.deepEqual(mcp.result.structuredContent.data.items.map(({key})=>key),expected,format+' MCP');
    if (format==='round5') {
      const bad=await snapshot(session!.id,undefined,true,q.replace('DESC','ASC'));
      await rejected(await f.request(f.member,'/query/search?'+new URLSearchParams({q,limit:'3',cursor:bad})),400,'INVALID_INPUT');
      const resumed=await response<{nextCursor:string}>(await f.request(f.member,'/query/search?'+
        new URLSearchParams({q,limit:'1',cursor:native})),200);
      assert.ok(resumed.nextCursor && !resumed.nextCursor.startsWith('s1_'));
    }
  });
});

test('a second API replica continues with current TQL membership and permissions after overlapping edits',async t=>{
  const f=await issueFixture(t);
  const issues:{key:string;id:string}[]=[];
  for (let i=0;i<9;i++) issues.push(await response(await f.request(f.admin,f.list,'POST',{
    title:`Отгрузочная партия №${i}`,labels:['доставка'],
  }),201));
  await f.db.pool.query(`UPDATE issues SET updated_at='2026-02-04T11:00:00Z'::timestamptz+
    number*interval '3 minutes' WHERE project_id=$1`,[f.main.id]);
  const {rows:[level]}=await f.db.pool.query<{id:string}>(`
    INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Финансы',$2) RETURNING id`,
    [f.main.id,['user:'+f.admin.id]]);
  const q="project = SHIP AND labels = 'доставка' ORDER BY updated ASC";
  const params=(cursor?:string)=>new URLSearchParams({q,limit:'3',...(cursor&&{cursor})});
  type Page={items:{key:string}[];nextCursor:string|null};
  const committed=await f.db.pool.connect();
  const rolledBack=await f.db.pool.connect();
  try {
    await committed.query('BEGIN');
    await rolledBack.query('BEGIN');
    await committed.query('UPDATE issues SET updated_at=clock_timestamp(),security_level_id=$1 WHERE id=$2',
      [level!.id,issues[6]!.id]);
    await rolledBack.query('UPDATE issues SET updated_at=clock_timestamp(),labels=ARRAY[]::text[] WHERE id=$1',[issues[7]!.id]);
    const first=await response<Page>(await f.request(f.viewer,'/query/search?'+params()),200);
    await committed.query('COMMIT');
    await rolledBack.query('ROLLBACK');
    await f.db.pool.query('UPDATE issues SET updated_at=clock_timestamp(),labels=ARRAY[]::text[] WHERE id=$1',[issues[8]!.id]);
    const replica=await createApp();
    try {
      await replica.listen(0,'127.0.0.1');
      const base=await replica.getUrl();
      const seen=first.items.map(({key})=>key);
      let cursor=first.nextCursor;
      assert.ok(cursor);
      while (cursor) {
        const page:Page=await response<Page>(await fetch(base+'/api/query/search?'+params(cursor),{
          headers:{cookie:f.viewer.cookie},
        }),200);
        seen.push(...page.items.map(({key})=>key));
        cursor=page.nextCursor ?? '';
      }
      assert.deepEqual(seen,issues.filter((_,index)=>index!==6 && index!==8).map(({key})=>key));
    } finally {await replica.close();}
  } finally {
    await committed.query('ROLLBACK');
    await rolledBack.query('ROLLBACK');
    committed.release();
    rolledBack.release();
  }
});

test('a continuation skips several newly hidden chunks in a bounded number of queries',async t=>{
  const capture=requestSqlCapture(request=>request.url?.startsWith('/api/query/search')===true);
  t.after(capture.restore);
  const f=await issueFixture(t,capture.makeApp);
  await f.db.pool.query(`
    INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,updated_at)
    SELECT $1,n,t.id,s.id,r.id,'Партия для склада №'||n,$2,'2026-02-04T11:00:00Z'::timestamptz+n*interval '1 minute'
    FROM generate_series(1,600) n
    JOIN issue_types t ON t.project_id=$1 AND t.is_default
    JOIN issue_statuses s ON s.project_id=$1 AND s.is_default
    JOIN project_issue_priorities r ON r.project_id=$1 AND r.is_default`,[f.main.id,f.admin.id]);
  const {rows:[level]}=await f.db.pool.query<{id:string}>(`
    INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Финансы',$2) RETURNING id`,
    [f.main.id,['user:'+f.admin.id]]);
  const q='project = SHIP ORDER BY updated ASC';
  const read=(cursor?:string)=>f.request(f.viewer,'/query/search?'+new URLSearchParams({
    q,limit:'7',...(cursor&&{cursor}),
  })).then(result=>response<{items:{key:string}[];nextCursor:string|null}>(result,200));
  const first=await read();
  assert.ok(first.nextCursor);
  await f.db.pool.query('UPDATE issues SET security_level_id=$1 WHERE project_id=$2 AND number BETWEEN 8 AND 560',
    [level!.id,f.main.id]);
  const start=capture.count();
  const second=await read(first.nextCursor);
  assert.deepEqual(second.items.map(({key})=>key),Array.from({length:7},(_,i)=>'SHIP-'+(561+i)));
  assert.ok(capture.count()-start<=20);
  const third=await read(second.nextCursor!);
  assert.deepEqual(third.items.map(({key})=>key),Array.from({length:7},(_,i)=>'SHIP-'+(568+i)));
});
