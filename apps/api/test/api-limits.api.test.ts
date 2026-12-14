import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createApp} from '../src/bootstrap';
import {until, webhookPath, webhookReceiver, withWebhookEnv} from './fixtures/webhooks';
import {issueFixture, rejected, response} from './issues-fixture';
import {issueToolClient} from './mcp-issues-client';

const url = '/admin/api-limits';
const bucket = {capacity:1, refillPerMinute:1};

async function policy(f:Awaited<ReturnType<typeof issueFixture>>,settings:Record<string,unknown>) {
  const {version}=await response<{version:number}>(await f.request(f.admin,url),200);
  return response<{version:number}>(await f.request(f.admin,url,'PUT',{version,...settings}),200);
}

test('one hourly quota covers two personal tokens and a session of the same account',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const tokens:string[]=[];
  for (const name of ['Выгрузка накладных','Проверка реестра']) {
    const {secret}=await response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{name,scopes:['read']}),201);
    tokens.push(secret);
  }
  await policy(f,{pointsPerHour:6});
  const read=(secret:string)=>fetch(f.base+'/profile',{headers:{authorization:'Bearer '+secret}});
  const first=await read(tokens[0]!);
  await response(first,200);
  assert.equal(first.headers.get('X-RateLimit-Remaining'),'3');
  const second=await read(tokens[1]!);
  await response(second,200);
  assert.equal(second.headers.get('X-RateLimit-Remaining'),'0');
  await rejected(await f.request(f.member,'/profile'),429,'RATE_LIMITED');
  await rejected(await read(tokens[0]!),429,'RATE_LIMITED');
  await response(await f.request(f.viewer,'/profile'),200);
});

test('parallel result charges across replicas and credentials share one account balance',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  for (let i=1;i<=53;i++) await response(await f.request(f.member,f.list,'POST',{
    title:`Сверка поддонов по накладной ${i}`,
  }),201);
  const credentials:Record<string,string>[]=[{cookie:f.member.cookie}];
  for (const name of ['Складской клиент','Проверка отгрузок']) {
    const {secret}=await response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{name,scopes:['read']}),201);
    credentials.push({authorization:'Bearer '+secret});
  }
  await policy(f,{pointsPerHour:200});
  const replica=await createApp();
  try {
    await replica.listen(0,'127.0.0.1');
    const bases=[f.base,(await replica.getUrl())+'/api'];
    const search='/query/search?'+new URLSearchParams({q:'project = SHIP',limit:'50'});
    const replies=await Promise.all(Array.from({length:12},(_,i)=>fetch(bases[i%2]!+search,{headers:credentials[i%3]})));
    let ok=0;
    for (const reply of replies) {
      if (reply.ok) {
        assert.equal((await response<{items:unknown[]}>(reply,200)).items.length,50);
        ok++;
      } else {
        assert.equal(reply.headers.get('RateLimit-Reason'),'taskcup-points-quota');
        await rejected(reply,429,'RATE_LIMITED');
      }
    }
    assert.equal(ok,3);
    const {rows}=await f.db.pool.query<{credit:number}>("SELECT credit FROM api_limit_counters WHERE kind='quota'");
    assert.deepEqual(rows,[{credit:14}]);
  } finally {await replica.close();}
});

test('IPv6 rotations share the configured prefix budget and IPv4 is counted per address',async t=>{
  const proxy=process.env.TRUSTED_PROXY_HOST;
  process.env.TRUSTED_PROXY_HOST='127.0.0.1';
  t.after(()=>{
    if (proxy===undefined) delete process.env.TRUSTED_PROXY_HOST;
    else process.env.TRUSTED_PROXY_HOST=proxy;
  });
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const read=(address:string)=>fetch(f.base+'/status',{headers:{'x-forwarded-for':address}});
  await policy(f,{ip:bucket});
  for (const address of ['2001:db8:321:4::1','2001:db8:321:5::1','192.0.2.1','192.0.2.2'])
    await response(await read(address),200);
  await rejected(await read('2001:0db8:321:0004:abcd::2'),429,'RATE_LIMITED');
  await rejected(await read('::ffff:192.0.2.1'),429,'RATE_LIMITED');
  await policy(f,{ip:{...bucket,ipv6Prefix:65}});
  await response(await read('2001:db8:321:4::1'),200);
  await response(await read('2001:db8:321:4:8000::1'),200);
  await rejected(await read('2001:db8:321:4:7fff::1'),429,'RATE_LIMITED');
  const {version}=await response<{version:number}>(await f.request(f.admin,url),200);
  await rejected(await f.request(f.admin,url,'PUT',{version,ip:{...bucket,ipv6Prefix:129}}),400,'INVALID_INPUT');
  await rejected(await f.request(f.member,url,'PUT',{version,ip:{...bucket,ipv6Prefix:56}}),403,'FORBIDDEN');
});

test('the API quota charges estimated GraphQL work and objects returned by GraphQL and Jira search',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {secret}=await response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{
    name:'Реестр поставок',scopes:['read'],
  }),201);
  const created=await response<{key:string}>(await f.request(f.member,f.list,'POST',{
    title:'Доставка печатных плат',description:'Склад подтвердил приём груза',
  }),201);
  await policy(f,{pointsPerHour:300});
  const headers={authorization:'Bearer '+secret,'content-type':'application/json'};
  const graphql=(query:string)=>fetch(f.base+'/graphql',{method:'POST',headers,body:JSON.stringify({query})});
  const jira=(jql:string)=>fetch(new URL(f.base).origin+'/rest/api/3/search/jql?'+new URLSearchParams({jql,fields:'summary'}),{headers});
  const credits=async()=>(await f.db.pool.query<{credit:number}>(
    "SELECT credit FROM api_limit_counters WHERE kind='quota' AND subject=$1",['account/'+f.member.id],
  )).rows[0]!.credit;
  const aliases=(key:string)=>'{ '+Array.from({length:40},(_,i)=>'a'+i+': issue(key:"'+key+'") { id description }').join(' ')+' }';
  await response(await graphql('{ __typename }'),200);
  const baseline=await credits();
  const empty=await response<{data:Record<string,null>}>(await graphql(aliases('SHIP-999')),200);
  assert.ok(Object.values(empty.data).every(value=>value===null));
  const afterEmpty=await credits();
  assert.ok(baseline-afterEmpty>2,'forty missing aliases still require more work than a basic read');
  const populated=await graphql(aliases(created.key));
  const afterPopulated=await credits();
  assert.equal(populated.headers.get('X-RateLimit-Remaining'),String(afterPopulated));
  assert.equal(Object.keys((await response<{data:object}>(populated,200)).data).length,40);
  assert.equal(afterEmpty-afterPopulated-(baseline-afterEmpty),40,'each returned issue alias costs one more point');
  const searchEmpty=await response<{issues:unknown[]}>(await jira('key = SHIP-999'),200);
  assert.equal(searchEmpty.issues.length,0);
  const afterSearchEmpty=await credits();
  const search=await response<{issues:unknown[]}>(await jira('project = SHIP'),200);
  assert.equal(search.issues.length,1);
  assert.equal(afterSearchEmpty-await credits(),afterPopulated-afterSearchEmpty+1);

  await policy(f,{pointsPerHour:3});
  await rejected(await graphql(aliases(created.key)),429,'RATE_LIMITED');
  await response(await graphql('{ __typename }'),200);
});

test('fifty returned issues consume comparable quota over native REST, Jira, GraphQL and MCP',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  for (let i=0;i<55;i++)
    await response(await f.request(f.member,f.list,'POST',{title:'Складская накладная № '+(i+1)}),201);
  const {secret}=await response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{
    name:'Выгрузка накладных по API',scopes:['read'],
  }),201);
  const mcp=await issueToolClient(f,f.member,['read'],false);
  const headers={authorization:'Bearer '+secret,'content-type':'application/json'};
  const q='project = SHIP';
  await policy(f,{pointsPerHour:10000});
  const credits=async()=>(await f.db.pool.query<{credit:number}>(
    "SELECT credit FROM api_limit_counters WHERE kind='quota' AND subject=$1",['account/'+f.member.id],
  )).rows[0]?.credit ?? 10000;
  const search=async(path:string)=>response<{items:unknown[]}>(await fetch(f.base+path,{headers}),200);
  const cases=[
    {name:'TQL REST', read:async()=> (await search('/query/search?'+new URLSearchParams({q,limit:'50'}))).items},
    {name:'Project REST', read:async()=> (await search(f.list+'?limit=50')).items},
    {name:'Jira search', read:async()=> {
      const params=new URLSearchParams({jql:q,maxResults:'50',fields:'summary'});
      return (await response<{issues:unknown[]}>(await fetch(new URL('/rest/api/3/search/jql?'+params,f.base),{headers}),200)).issues;
    }},
    {name:'GraphQL connection', read:async()=> {
      const result=await response<{data:{issues:{nodes:unknown[]}}}>(await fetch(f.base+'/graphql',{
        method:'POST',headers,body:JSON.stringify({query:'{ issues(q:"'+q+'", first:50) { nodes { id key title } } }'}),
      }),200);
      return result.data.issues.nodes;
    }},
    {name:'MCP search', read:async()=> (await mcp<{items:unknown[]}>('searchIssuesUsingTql',{tql:q,limit:50})).items},
  ];
  const costs:Record<string,number>={};
  for (const {name,read} of cases) {
    const before=await credits();
    assert.equal((await read()).length,50,name);
    costs[name]=before-await credits();
  }
  t.diagnostic(JSON.stringify(costs));
  for (const [name,spent] of Object.entries(costs))
    assert.ok(spent>=52 && spent<=70,name+' cost '+spent+' points for 50 issues');
  await policy(f,{pointsPerHour:3});
  const name='searchIssuesUsingTql';
  const method='tools/call';
  const protocolVersion='2026-07-28';
  const limited=await fetch(new URL('/mcp?tools=all',f.base),{
    method:'POST',
    headers:{...headers,accept:'application/json, text/event-stream','mcp-protocol-version':protocolVersion,
      'mcp-method':method,'mcp-name':name},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method,params:{name,arguments:{tql:q,limit:8},_meta:{
      'io.modelcontextprotocol/protocolVersion':protocolVersion,'io.modelcontextprotocol/clientCapabilities':{},
    }}}),
  });
  assert.equal(limited.status,429,await limited.text());
  assert.equal(limited.headers.get('ratelimit-reason'),'taskcup-points-quota');
});

test('system administrators can open limits and find an exemption during a user block and burst',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {version}=await policy(f,{user:'blocked',burst:bucket});
  for (let i=0;i<2;i++) {
    await response(await f.request(f.admin,'/auth/setup'),200);
    await response(await f.request(f.admin,'/profile'),200);
    await response(await f.request(f.admin,'/auth/admin/verify'),200);
    await response(await f.request(f.admin,url),200);
    await response(await f.request(f.admin,url+'/restricted'),200);
  }
  const picker='/users?'+new URLSearchParams({q:'Ведущий'});
  const {items}=await response<{items:{id:string}[]}>(await f.request(f.admin,picker),200);
  assert.ok(items.some(person=>person.id===f.member.id));
  await response(await f.request(f.admin,picker),200);
  await rejected(await f.request(f.admin,'/projects'),429,'RATE_LIMITED');
  await rejected(await f.request(f.member,'/profile'),429,'RATE_LIMITED');
  await response(await f.request(f.admin,url,'PUT',{version,exemptUserIds:[f.member.id]}),200);
  await response(await f.request(f.member,'/profile'),200);
  const limited=await f.request(f.member,'/profile');
  assert.equal(limited.headers.get('ratelimit-reason'),'taskcup-burst-based');
  await rejected(limited,429,'RATE_LIMITED');
});

test('an actual-object quota wait rereads GraphQL, Jira and REST after project access is revoked',async t=>{
  const previous=process.env.API_RATE_WAIT_MS;
  process.env.API_RATE_WAIT_MS='900';
  t.after(()=>{
    if (previous===undefined) delete process.env.API_RATE_WAIT_MS;
    else process.env.API_RATE_WAIT_MS=previous;
  });
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {secret}=await response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{
    name:'Чтение накладных',scopes:['read'],
  }),201);
  for (const title of ['Складская накладная','Закрытая ведомость'])
    await response(await f.request(f.member,f.list,'POST',{title}),201);
  const headers={authorization:'Bearer '+secret,'content-type':'application/json'};
  const reads=[
    {read:()=>fetch(f.base+'/graphql',{method:'POST',headers,body:JSON.stringify({
      query:'{ a: issue(key:"SHIP-1") { id } b: issue(key:"SHIP-2") { id } }',
    })}),inspect:(body:unknown)=>assert.deepEqual(body,{data:{a:null,b:null}})},
    {read:()=>fetch(new URL(f.base).origin+'/rest/api/3/search/jql?maxResults=3',{headers}),
      inspect:(body:unknown)=>assert.deepEqual(body,{isLast:true,issues:[]})},
    {read:()=>fetch(f.base+'/query/search?'+new URLSearchParams({q:'ORDER BY created',limit:'3'}),{headers}),
      inspect:(body:unknown)=>assert.deepEqual(body,{count:0,items:[],nextCursor:null})},
  ];
  const original=f.db.pool.query;
  let observed=false;
  f.db.pool.query=function (this:typeof f.db.pool,...args:unknown[]) {
    const result:unknown=Reflect.apply(original,this,args);
    if (typeof args[0]!=='string' || !args[0].includes('api_limit_admit') ||
      !Array.isArray(args[1]) || args[1][8]!==true) return result;
    return Promise.resolve(result).then(value=>{observed=true;return value;});
  } as typeof original;
  try {
    for (const {read,inspect} of reads) {
      await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member') ON CONFLICT DO NOTHING",[f.main.id,f.member.id]);
      await policy(f,{pointsPerHour:3});
      observed=false;
      const waiting=read();
      await until(()=>observed || undefined,'the actual-object charge was not attempted');
      await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[f.main.id,f.member.id]);
      await policy(f,{pointsPerHour:30});
      inspect(await response(await waiting,200));
    }
  } finally {f.db.pool.query=original;}
});

test('anonymous traffic and invalid credentials share one per-IP admission counter',async t=>{
  const proxy=process.env.TRUSTED_PROXY_HOST;
  delete process.env.TRUSTED_PROXY_HOST;
  t.after(()=>{
    if (proxy===undefined) delete process.env.TRUSTED_PROXY_HOST;
    else process.env.TRUSTED_PROXY_HOST=proxy;
  });
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const document=await response<{paths:Record<string,{post:{responses:{429:{headers:object}}}}>}>(
    await fetch(f.base+'/openapi.json'),200,
  );
  assert.ok(Object.hasOwn(document.paths['/auth/login']!.post.responses[429].headers,'RateLimit-Reason'));
  await policy(f,{ip:{capacity:3,refillPerMinute:1}});
  const publicRead=()=>fetch(f.base+'/status');
  const invalidLogin=()=>fetch(f.base+'/auth/login',{method:'POST',headers:{
    origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json','x-forwarded-for':'198.51.100.8',
  },body:JSON.stringify({email:'missing@example.test',password:'Пароль от другой учётной записи'})});
  await response(await publicRead(),200);
  await rejected(await invalidLogin(),401,'INVALID_CREDENTIALS');
  await rejected(await fetch(f.base+'/profile',{headers:{authorization:'Bearer invalid-token'}}),401,'UNAUTHENTICATED');
  const blocked=await invalidLogin();
  assert.equal(blocked.headers.get('RateLimit-Reason'),'taskcup-ip-based');
  await rejected(blocked,429,'RATE_LIMITED');
  const {rows}=await f.db.pool.query<{subject:string;owner:string|null}>("SELECT subject,owner FROM api_limit_counters WHERE kind='ip'");
  assert.deepEqual(rows.map(({subject,owner})=>({isHash:/^[0-9a-f]{64}$/.test(subject),owner})),[{isHash:true,owner:null}]);
  await response(await f.request(f.member,'/profile'),200);
  await response(await f.request(f.admin,'/auth/setup'),200);
  await rejected(await fetch(f.base+'/status',{headers:{cookie:'taskcup_session=bogus'}}),429,'RATE_LIMITED');
  process.env.TRUSTED_PROXY_HOST='127.0.0.1';
  for (const ip of ['198.51.100.8','::ffff:198.51.100.8','203.0.113.9']) {
    const result=await fetch(f.base+'/status',{headers:{'x-forwarded-for':ip}});
    assert.equal(Number(result.headers.get('X-RateLimit-Remaining')),ip.startsWith('::ffff') ? 1 : 2);
    await response(result,200);
  }
});

test('trusted ingress probes keep anonymous IP capacity available to the browser',async t=>{
  const proxy=process.env.TRUSTED_PROXY_HOST;
  process.env.TRUSTED_PROXY_HOST='127.0.0.1';
  t.after(()=>{
    if (proxy===undefined) delete process.env.TRUSTED_PROXY_HOST;
    else process.env.TRUSTED_PROXY_HOST=proxy;
  });
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await policy(f,{ip:bucket});
  const headers={'x-taskcup-network-probe':'1'};
  for (let i=0;i<3;i++) {
    assert.equal((await fetch(f.base+'/status',{method:'HEAD',headers})).status,200);
    await response(await fetch(f.base+'/policies/admission',{headers}),204);
  }
  await response(await fetch(f.base+'/status'),200);
  await rejected(await fetch(f.base+'/status',{headers}),429,'RATE_LIMITED');
  assert.equal((await fetch(f.base+'/status',{method:'HEAD'})).status,429);
  delete process.env.TRUSTED_PROXY_HOST;
  assert.equal((await fetch(f.base+'/status',{method:'HEAD',headers})).status,429);
});

test('system administrators can reopen their own profile and edit limits after blocking users and exhausting sessions',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const sessionLimit=await policy(f,{session:bucket});
  await response(await f.request(f.admin,'/projects'),200);
  await response(await f.request(f.admin,'/profile'),200);
  await rejected(await f.request(f.admin,'/projects'),429,'RATE_LIMITED');
  const userLimit=await response<{version:number}>(await f.request(f.admin,url,'PUT',{version:sessionLimit.version,user:'blocked'}),200);
  await response(await f.request(f.admin,'/profile'),200);
  await rejected(await f.request(f.viewer,'/profile'),429,'RATE_LIMITED');
  await response(await f.request(f.admin,url,'PUT',{version:userLimit.version,user:null}),200);
  await response(await f.request(f.viewer,'/profile'),200);
});

test('policy revisions retain unrelated user and session counters, including restrictions; replicas see a new rule',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const replica=await createApp();
  try {
    await replica.listen(0,'127.0.0.1');
    const base=(await replica.getUrl())+'/api';
    const other=()=>fetch(base+'/profile',{headers:{cookie:f.member.cookie}});
    await response(await other(),200);
    const initial=await policy(f,{user:bucket,session:bucket});
    await response(await f.request(f.member,'/profile'),200);
    await until(async()=>{
      const result=await other();
      const limited=result.status===429;
      await result.text();
      return limited || undefined;
    },'replica did not observe the newly activated user and session rules');
    const changed=await response<{version:number}>(await f.request(f.admin,url,'PUT',{version:initial.version,pointsPerHour:100}),200);
    const restricted=await response<{items:{userId:string;kind:string}[]}>(await f.request(f.admin,url+'/restricted'),200);
    assert.deepEqual(restricted.items.filter(item=>item.userId===f.member.id).map(item=>item.kind).sort(),['session','user']);
    await rejected(await f.request(f.member,'/profile'),429,'RATE_LIMITED');
    await response(await f.request(f.admin,url,'PUT',{version:changed.version,user:null}),200);
    const stillLimited=await f.request(f.member,'/profile');
    assert.equal(stillLimited.headers.get('RateLimit-Reason'),'taskcup-session-based');
    await rejected(stillLimited,429,'RATE_LIMITED');
  } finally {await replica.close();}
});

test('warmed empty policy makes no admission SQL or dynamic issue permission lookups',async t=>{
  const f=await issueFixture(t);
  const issue=await response<{key:string}>(await f.request(f.member,f.list,'POST',{title:'Проверить маркировку'}),201);
  const path='/issues/'+issue.key+'/comments';
  const comment=await response<{id:string;version:number}>(await f.request(f.member,path,'POST',{body:'Склад ждёт сверки'}),201);
  await response(await f.request(f.member,'/profile'),200);
  const queries:string[]=[];
  const original=f.db.pool.query;
  f.db.pool.query=function (this:typeof f.db.pool,...args:unknown[]) {
    if(typeof args[0]==='string') queries.push(args[0]);
    return Reflect.apply(original,this,args);
  };
  try {
    await response(await f.request(f.member,'/profile'),200);
    await response(await f.request(f.member,path+'/'+comment.id,'PATCH',{version:comment.version,body:'Сверка завершена'}),200);
  } finally {f.db.pool.query=original;}
  const extra=queries.filter(sql=>/api_limit_admit|SELECT version,settings FROM api_limit_policy|SELECT author_id FROM issue_comments WHERE id=\$1 AND issue_id=\$2/.test(sql));
  t.diagnostic('Unneeded SQL statements: '+JSON.stringify(extra));
  assert.deepEqual(extra,[]);
});

test('administrators manage versioned API limits and session exemptions', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await rejected(await f.request(f.member,url),403,'FORBIDDEN');
  const settings = await response<{version:number}>(await f.request(f.admin,url),200);
  await rejected(await f.request(f.admin,url,'PUT',{version:settings.version,user:{capacity:-1,refillPerMinute:1}}),400,'INVALID_INPUT');
  const policy = {version:settings.version,user:bucket,exemptUserIds:[f.viewer.id]};
  await response(await f.request(f.admin,url,'PUT',policy),200);
  await rejected(await f.request(f.admin,url,'PUT',policy),409,'CONFLICT');
  await response(await f.request(f.member,'/profile'),200);
  const limited = await f.request(f.member,'/profile');
  assert.equal(limited.headers.get('ratelimit-reason'),'taskcup-user-based');
  assert.equal(limited.headers.get('x-ratelimit-limit'),'1');
  assert.equal(limited.headers.get('x-ratelimit-remaining'),'0');
  assert.equal(limited.headers.get('x-ratelimit-nearlimit'),'true');
  assert.ok(Number(limited.headers.get('retry-after'))>0);
  assert.ok(Number.isFinite(Date.parse(limited.headers.get('x-ratelimit-reset') ?? '')));
  await rejected(limited,429,'RATE_LIMITED');
  const active = await response<{items:{userId:string}[]}>(await f.request(f.admin,url+'/restricted'),200);
  assert.ok(active.items.some(item=>item.userId===f.member.id));
  await response(await f.request(f.viewer,'/profile'),200);
  await response(await f.request(f.viewer,'/profile'),200);
});

test('weighted quota is shared across endpoints, while burst admission is isolated and rejected calls are not charged',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const issued=await response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{
    name:'Ночной импорт складских остатков',scopes:['read'],
  }),201);
  const {version}=await response<{version:number}>(await f.request(f.admin,url),200);
  await response(await f.request(f.admin,url,'PUT',{version,pointsPerHour:6,burst:bucket}),200);
  const read=(path:string)=>fetch(f.base+path,{headers:{authorization:'Bearer '+issued.secret}});
  await response(await read('/profile'),200);
  const burst=await read('/profile');
  assert.equal(burst.headers.get('ratelimit-reason'),'taskcup-burst-based');
  await rejected(burst,429,'RATE_LIMITED');
  await response(await read('/projects'),200);
  const {rows:[quota]}=await f.db.pool.query<{credit:number}>(`
    SELECT credit FROM api_limit_counters WHERE kind='quota' AND subject=$1`,['account/'+f.member.id]);
  assert.equal(quota?.credit,0,'identity read costs 3 and the project page costs 2 plus one result');
  const limited=await read('/query/count?q=project%20%3D%20SHIP');
  assert.equal(limited.headers.get('ratelimit-reason'),'taskcup-points-quota');
  assert.equal(limited.headers.get('x-ratelimit-remaining'),'0');
  for (const path of ['/rest/api/2/search','/rest/api/3/search/jql','/rest/api/3/project/search','/rest/agile/1.0/board']) {
    const compatible=await fetch(new URL(path,f.base),{
      headers:{authorization:'Bearer '+issued.secret},
    });
    assert.equal(compatible.status,429,path);
    assert.equal(compatible.headers.get('ratelimit-reason'),'jira-quota-tenant-based',path);
  }
  const extension=await fetch(new URL('/rest/api/3/taskcup/projects/by-key/SHIP',f.base),{
    headers:{authorization:'Bearer '+issued.secret},
  });
  assert.equal(extension.status,429);
  assert.equal(extension.headers.get('ratelimit-reason'),'taskcup-points-quota');
  const reset=new Date(limited.headers.get('x-ratelimit-reset') ?? '');
  assert.equal(reset.getUTCMinutes(),0);
  await rejected(limited,429,'RATE_LIMITED');
  await response(await f.request(f.viewer,'/projects'),200);
});

test('a custom user exception overrides a global block and can be replaced by a full block',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {version}=await response<{version:number}>(await f.request(f.admin,url),200);
  const policy={version,user:'blocked',userOverrides:{[f.member.id]:bucket}};
  await rejected(await f.request(f.admin,url,'PUT',{...policy,exemptUserIds:[f.member.id]}),400,'INVALID_INPUT');
  const change=await response<{version:number;exemptUsers:{name:string}[]}>(await f.request(f.admin,url,'PUT',policy),200);
  assert.deepEqual(change.exemptUsers.map(person=>person.name),['Ведущий Карандашей']);
  const denied=await f.request(f.viewer,'/profile');
  assert.equal(denied.headers.get('x-ratelimit-limit'),'0');
  await rejected(denied,429,'RATE_LIMITED');
  await response(await f.request(f.member,'/profile'),200);
  const limited=await f.request(f.member,'/profile');
  assert.equal(limited.headers.get('x-ratelimit-limit'),'1');
  await rejected(limited,429,'RATE_LIMITED');
  await response(await f.request(f.admin,url,'PUT',{
    version:change.version,user:null,userOverrides:{[f.member.id]:'blocked'},
  }),200);
  await response(await f.request(f.viewer,'/profile'),200);
  await rejected(await f.request(f.member,'/profile'),429,'RATE_LIMITED');
});

test('an issue write budget is shared across API replicas and independent of other issues and unauthorized traffic',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const create=async (title:string)=>response<{key:string}>(await f.request(f.member,f.list,'POST',{title}),201);
  const limit='/issues/'+(await create('Проверить груз из Севильи')).key;
  const other='/issues/'+(await create('Пересчитать независимую поставку')).key;
  const comment=await response<{id:string;version:number}>(await f.request(f.member,other+'/comments','POST',
    {body:'Первая накладная поступила'}),201);
  const {version}=await response<{version:number}>(await f.request(f.admin,url),200);
  await response(await f.request(f.admin,url,'PUT',{version,issue:{short:1,long:2}}),200);
  const replica=await createApp();
  const edit=(base:string,cookie:string,path:string,title:string)=>fetch(base+path,{
    method:'PATCH',headers:{cookie,origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json'},
    body:JSON.stringify({title}),
  });
  try {
    await replica.listen(0,'127.0.0.1');
    const replicaBase=(await replica.getUrl())+'/api';
    await rejected(await edit(f.base,f.viewer.cookie,limit,'Запрещённое изменение'),403,'FORBIDDEN');
    const update=await response<{title:string}>(await edit(replicaBase,f.member.cookie,limit,'Склад подтвердил получение'),200);
    assert.equal(update.title,'Склад подтвердил получение');
    const blocked=await edit(f.base,f.admin.cookie,limit,'Не дошло до записи');
    assert.equal(blocked.headers.get('ratelimit-reason'),'taskcup-per-issue-on-write');
    await rejected(blocked,429,'RATE_LIMITED');
    await response(await f.request(f.member,limit),200);
    const revised=await response<{body:string}>(await f.request(f.member,other+'/comments/'+comment.id,'PATCH',{
      body:'Вторая накладная поступила',version:comment.version,
    }),200);
    assert.equal(revised.body,'Вторая накладная поступила');
    await rejected(await edit(replicaBase,f.member.cookie,other,'Остатки пересчитаны'),429,'RATE_LIMITED');
  } finally {await replica.close();}
});

test('session refill waits for capacity and rechecks a revoked session before admitting a waiting request',async t=>{
  const old=process.env.API_RATE_WAIT_MS;
  process.env.API_RATE_WAIT_MS='2000';
  t.after(()=>{if (old===undefined) delete process.env.API_RATE_WAIT_MS;else process.env.API_RATE_WAIT_MS=old;});
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {version}=await response<{version:number}>(await f.request(f.admin,url),200);
  await response(await f.request(f.admin,url,'PUT',{version,session:{capacity:1,refillPerMinute:60}}),200);
  await response(await f.request(f.member,'/profile'),200);
  const start=performance.now();
  await response(await f.request(f.member,'/profile'),200);
  assert.ok(performance.now()-start>=650,'request waited for a token refill');
  const waiting=f.request(f.member,'/profile');
  await until(async ()=>{
    const {rowCount}=await f.db.pool.query(`SELECT FROM api_limit_counters WHERE owner=$1 AND kind='session'
      AND restricted_until>clock_timestamp()`,[f.member.id]);
    return rowCount ? true : undefined;
  },'waiting request did not encounter a depleted session budget');
  await f.db.pool.query('DELETE FROM sessions WHERE user_id=$1',[f.member.id]);
  await rejected(await waiting,401,'UNAUTHENTICATED');
  const active=await response<{items:{userId:string}[]}>(await f.request(f.admin,url+'/restricted'),200);
  assert.ok(!active.items.some(item=>item.userId===f.member.id));
  await response(await f.request(f.viewer,'/profile'),200);
});

test('a limits change publishes only its version to system webhook subscribers and records the administrator in the audit',async t=>{
  withWebhookEnv(t);
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const hook=await webhookReceiver(t,({reply})=>reply.writeHead(204).end());
  const input={name:'Оповещение о смене настроек',url:hook.url,events:['api-limits.changed']};
  await rejected(await f.request(f.admin,webhookPath(f),'POST',input),400,'WEBHOOK_EVENT_SCOPE');
  await response(await f.request(f.admin,'/admin/webhooks','POST',input),201);
  const {version}=await response<{version:number}>(await f.request(f.admin,url),200);
  await response(await f.request(f.admin,url,'PUT',{version,exemptUserIds:[f.viewer.id]}),200);
  const {body}=await until(()=>hook.requests[0],'no public settings change event');
  assert.equal(body.event,'api-limits.changed');
  assert.deepEqual(body.objects,[{kind:'api-limits',version:version+1}]);
  assert.ok(!JSON.stringify(body).includes(f.viewer.id));
  const {rows}=await f.db.pool.query(
    "SELECT actor_id,action FROM audit_entries WHERE action='api-limits.manage'");
  assert.deepEqual(rows,[{actor_id:f.admin.id,action:'api-limits.manage'}]);
});

test('live and ready probes across API replicas leave the anonymous IP budget untouched',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await policy(f,{ip:bucket});
  const replica=await createApp();
  try {
    await replica.listen(0,'127.0.0.1');
    const bases=[f.base,(await replica.getUrl())+'/api'];
    for (const base of bases) {
      for (let i=0;i<3;i++) {
        await response(await fetch(base+'/health/live'),200);
        await response(await fetch(base+'/health/ready'),200);
      }
    }
    await response(await fetch(bases[0]+'/status'),200);
    await rejected(await fetch(bases[1]+'/status'),429,'RATE_LIMITED');
    await response(await fetch(bases[1]+'/health/live'),200);
    await response(await fetch(bases[1]+'/health/ready'),200);
  } finally {await replica.close();}
});
