import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as pause} from 'node:timers/promises';
import {IncomingMessage,request as httpRequest} from 'node:http';
import {Socket} from 'node:net';
import {issueFixture,response} from './issues-fixture';
import {tokenHash} from '../src/core';
const version='2026-07-28';
const metadata={'io.modelcontextprotocol/protocolVersion':version,'io.modelcontextprotocol/clientCapabilities':{}};
const headers=(secret:string,method:string)=>({authorization:'Bearer '+secret,'content-type':'application/json',
  accept:'application/json, text/event-stream','mcp-protocol-version':version,'mcp-method':method});
const rpc=(method:string,params:Record<string,unknown>={})=>JSON.stringify({jsonrpc:'2.0',id:1,method,params:{...params,_meta:metadata}});
async function credential(f:Awaited<ReturnType<typeof issueFixture>>){
  return (await response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{name:'Помощник',scopes:['write']}),201)).secret;
}
test('MCP rejects a revoked bearer even if the authenticated upload was already admitted',async t=>{
  const f=await issueFixture(t);
  const secret=await credential(f);
  const call=httpRequest(new URL('/mcp?tools=all',f.base),{method:'POST',headers:{...headers(secret,'tools/call'),'mcp-name':'getVisibleProjectsList'}});
  const result=new Promise<{body:string;status:number}>((resolve,reject)=>{
    call.once('error',reject);
    call.once('response',res=>{
      let body='';
      res.setEncoding('utf8').on('data',chunk=>{body+=chunk;}).on('end',()=>resolve({body,status:res.statusCode!}));
    });
  });
  call.write(' ');
  try{
    for(let n=0;;n++){
      if((await f.db.pool.query('SELECT FROM mcp_budgets WHERE subject=$1',['user/'+f.member.id])).rowCount) break;
      assert.ok(n<200,'request was not admitted');
      await pause(10);
    }
    await f.db.pool.query('UPDATE api_tokens SET revoked_at=clock_timestamp() WHERE token_hash=$1',[tokenHash(secret)]);
    call.end(rpc('tools/call',{name:'getVisibleProjectsList',arguments:{}}));
    const settled=await result;
    assert.equal(settled.status,401);
    assert.ok(!settled.body.includes(f.main.id));
    assert.equal((await f.db.pool.query("SELECT FROM audit_entries WHERE via='mcp'")).rowCount,0);
  }finally{call.destroy();}
});

test('MCP rate budgets span credentials of a user and wait until the deadline',async t=>{
  const restore=['MCP_RATE_LIMIT','MCP_RATE_WINDOW_MS','MCP_RATE_WAIT_MS'].map(k=>[k,process.env[k]] as const);
  for(const [k,v] of [['MCP_RATE_LIMIT','1'],['MCP_RATE_WINDOW_MS','60000'],['MCP_RATE_WAIT_MS','120']] as const) process.env[k]=v;
  t.after(()=>{for(const [k,v] of restore){if(v===undefined) delete process.env[k];else process.env[k]=v;}});
  const f=await issueFixture(t);
  const call=(token:string)=>fetch(new URL('/mcp',f.base),{method:'POST',headers:headers(token,'server/discover'),body:rpc('server/discover')});
  const a=await credential(f),b=await credential(f);
  assert.equal((await call(a)).status,200);
  const start=performance.now();
  const limited=await call(b);
  assert.equal(limited.status,429);
  assert.ok(performance.now()-start>=100);
  assert.ok(Number(limited.headers.get('Retry-After'))>0);
  await f.db.pool.query("UPDATE mcp_budgets SET reset_at=clock_timestamp()+interval '40 milliseconds'");
  assert.equal((await call(b)).status,200);
  // Isolate the same client's budget after resetting only the user's window.
  await f.db.pool.query("UPDATE mcp_budgets SET reset_at=now() WHERE subject=$1",['user/'+f.member.id]);
  assert.equal((await call(b)).status,429);
});

test('MCP board mutations check scope and domain permissions on a single database connection',async t=>{
  const saved=process.env.DATABASE_POOL_SIZE;
  process.env.DATABASE_POOL_SIZE='1';
  t.after(()=>{if(saved===undefined) delete process.env.DATABASE_POOL_SIZE;else process.env.DATABASE_POOL_SIZE=saved;});
  const f=await issueFixture(t);
  const {issueToolClient}=await import('./mcp-issues-client');
  const call=await issueToolClient(f,f.admin,['project:admin','write']);
  const board=await call<{id:string}>('createBoard',{projectId:f.main.id,fields:{kind:'scrum',name:'Логистика'}});
  const sprint=await call<{id:string;name:string}>('createSprint',{boardId:board.id,fields:{name:'Погрузка'}});
  assert.equal(sprint.name,'Погрузка');
});

test('MCP queued writes honor credential revocation and administrative demotion before execution',async t=>{
  for(const change of ['revoke','demote'] as const) await t.test(change,async t=>{
    const f=await issueFixture(t);
    await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.member.id]);
    await f.db.pool.query("UPDATE permission_rules SET principals=ARRAY['sysadmin'] WHERE action='issue.create'");
    const secret=await credential(f);
    const writer=await f.db.pool.connect();
    try {
      await writer.query('BEGIN');
      const {AccessService}=await import('../src/core');
      await f.app.get(AccessService).lockPermissionChanges(writer);
      const call=fetch(new URL('/mcp?tools=all',f.base),{method:'POST',headers:{...headers(secret,'tools/call'),'mcp-name':'createIssue'},
        body:rpc('tools/call',{name:'createIssue',arguments:{projectId:f.main.id,title:'Проверка полномочий'}})});
      for(let n=0;;n++){
        const waiting=await writer.query(`SELECT FROM pg_stat_activity WHERE datname=current_database() AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`);
        if(waiting.rowCount) break;
        assert.ok(n<150,'tool did not reach its permission lock');
        await pause(10);
      }
      if(change==='revoke') await writer.query('UPDATE api_tokens SET revoked_at=now() WHERE token_hash=$1',[tokenHash(secret)]);
      else await writer.query('UPDATE users SET sysadmin=false WHERE id=$1',[f.member.id]);
      await writer.query('COMMIT');
      const reply=await call;
      if(change==='revoke'){
        assert.equal(reply.status,401);
        assert.match(reply.headers.get('www-authenticate')??'',/oauth-protected-resource\/mcp/);
      }else{
        const error=await response<{result:{isError:boolean;structuredContent:{error:{status:number}}}}>(reply,200);
        assert.equal(error.result.isError,true);
        assert.equal(error.result.structuredContent.error.status,403);
      }
      assert.equal((await f.db.pool.query('SELECT FROM issues WHERE project_id=$1',[f.main.id])).rowCount,0);
    }finally{
      await writer.query('ROLLBACK');
      writer.release();
    }
  });
});

test('MCP charges admitted users independently on a shared OAuth client and enforces its aggregate ceiling',async t=>{
  const saved=process.env.MCP_RATE_LIMIT;
  process.env.MCP_RATE_LIMIT='1';
  t.after(()=>{if(saved===undefined) delete process.env.MCP_RATE_LIMIT;else process.env.MCP_RATE_LIMIT=saved;});
  const {oauthFixture}=await import('./fixtures/oauth');
  const f=await oauthFixture(t);
  const params={...f.params,scope:'read',resource:'http://taskcup.test/mcp'};
  const token=async(user:typeof f.member)=>{
    const {review_token}=await response<{review_token:string}>(await f.request(user,'/oauth/consent?'+new URLSearchParams(params)),200);
    const {url}=await response<{url:string}>(await f.request(user,'/oauth/consent','POST',{...params,allow:true,review_token}),200);
    return (await response<{access_token:string}>(await f.exchange(new URL(url).searchParams.get('code')!,{resource:params.resource}),200)).access_token;
  };
  const a=await token(f.member),b=await token(f.viewer);
  const call=(secret:string)=>fetch(new URL('/mcp',f.base),{method:'POST',headers:headers(secret,'server/discover'),body:rpc('server/discover')});
  assert.equal((await call(a)).status,200);
  assert.equal((await call(a)).status,429);
  assert.equal((await call(b)).status,200);
  await f.db.pool.query("UPDATE mcp_budgets SET spent=CASE WHEN subject=$1 THEN 10 ELSE 0 END",['client/'+f.clientId]);
  assert.equal((await call(b)).status,429);
});

test('MCP client policy rejection leaves the MCP budget untouched',async t=>{
  const f=await issueFixture(t),secret=await credential(f);
  await f.db.pool.query("UPDATE mcp_settings SET allow_api_tokens=false");
  const call=()=>fetch(new URL('/mcp',f.base),{method:'POST',headers:headers(secret,'server/discover'),body:rpc('server/discover')});
  assert.equal((await call()).status,403);
  assert.equal((await f.db.pool.query('SELECT FROM mcp_budgets')).rowCount,0);
  await f.db.pool.query("UPDATE mcp_settings SET allow_api_tokens=true");
  assert.equal((await call()).status,200);
});

test('general MCP bodies stop at one MiB, including chunked requests',async t=>{
  const f=await issueFixture(t),secret=await credential(f);
  const target=new URL('/mcp',f.base);
  const method='server/discover';
  const exact=rpc(method).padEnd(1024*1024);
  const post=(body:string)=>fetch(target,{method:'POST',headers:headers(secret,method),body});
  const declared=httpRequest(target,{method:'POST',headers:{...headers(secret,method),'content-length':String(exact.length+1)}});
  try{
    const rejected=new Promise<number>((resolve,reject)=>{
      declared.on('error',reject).on('response',res=>{res.resume();resolve(res.statusCode!);});
      declared.setTimeout(3000,()=>declared.destroy(Error('declared oversize request waited for body bytes')));
    });
    declared.flushHeaders();
    assert.equal(await rejected,413);
  }finally{declared.destroy();}
  assert.equal((await post(exact)).status,200);
  assert.equal((await post(exact+' ')).status,413);
  const req=httpRequest(target,{method:'POST',headers:headers(secret,method)});
  const reply=new Promise<number>((resolve,reject)=>{
    req.on('error',reject).on('response',res=>{res.resume();resolve(res.statusCode!);});
    req.setTimeout(3000,()=>req.destroy(Error('body reader waited for more data after crossing the limit')));
  });
  req.write(exact);
  req.write(' '); // No end-of-stream or declared length to assist the reader.
  try{assert.equal(await reply,413);}finally{req.destroy();}
});

test('legacy session initialization evicts oldest sessions per credential under concurrency',async t=>{
  const f=await issueFixture(t),a=await credential(f),b=await credential(f);
  const version='2025-11-25',url=new URL('/mcp',f.base);
  const post=(token:string,method:string,params:unknown,extra:Record<string,string>={})=>fetch(url,{method:'POST',
    headers:{authorization:'Bearer '+token,accept:'application/json, text/event-stream','content-type':'application/json',...extra},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
  const start=async(token:string)=>{
    const reply=await post(token,'initialize',{protocolVersion:version,capabilities:{},clientInfo:{name:'Терминал',version:'1'}});
    const id=reply.headers.get('mcp-session-id');
    assert.equal(reply.status,200);
    assert.ok(id);
    return id;
  };
  const ping=(token:string,id:string)=>post(token,'ping',{}, {'mcp-session-id':id,'mcp-protocol-version':version});
  const first=await start(a),other=await start(b);
  // The other 18 sessions model existing installations before concurrent replacements.
  await f.db.pool.query(`INSERT INTO mcp_sessions SELECT gen_random_uuid(),owner_id,credential,version,expires_at+interval '1 millisecond'
    FROM mcp_sessions CROSS JOIN generate_series(1,18) WHERE id=$1`,[first]);
  const latest=await Promise.all([start(a),start(a)]);
  assert.equal((await ping(a,first)).status,404);
  assert.equal((await ping(b,other)).status,200);
  for(const id of latest) assert.equal((await ping(a,id)).status,200);
  assert.equal((await f.db.pool.query('SELECT FROM mcp_sessions WHERE owner_id=$1',[f.member.id])).rowCount,21);
});

test('attachment readers share two slots across replicas and release them when a client disconnects',async t=>{
  const f=await issueFixture(t),secret=await credential(f);
  const method='tools/call',name='uploadAttachmentToIssue';
  const h={...headers(secret,method),'mcp-name':name};
  const {createApp}=await import('../src/bootstrap');
  const replica=await createApp();
  await replica.listen(0,'127.0.0.1');
  const endpoint=new URL('/mcp?tools=all',await replica.getUrl());
  const held=Array.from({length:2},()=>{
    const req=httpRequest(new URL('/mcp?tools=all',f.base),{method:'POST',headers:h});
    req.on('error',()=>undefined);
    req.write(' ');
    return req;
  });
  try{
    for(let n=0;;n++){
      const readers=await f.db.pool.query('SELECT FROM mcp_upload_readers WHERE owner_id=$1',[f.member.id]);
      if(readers.rowCount===2) break;
      assert.ok(n<300,'the two open attachment requests must own their reader slots');
      await pause(10);
    }
    const call=()=>fetch(endpoint,{method:'POST',headers:h,body:rpc(method,{name,arguments:{}})});
    const busy=await call();
    assert.equal(busy.status,429);
    assert.ok(Number(busy.headers.get('Retry-After'))>=1);
    held[0]!.destroy();
    const released=await response<{result:{isError:boolean}}>(await call(),200);
    assert.equal(released.result.isError,true); // validation ran after a reader slot became available
  }finally{
    for(const req of held) req.destroy();
    await replica.close();
  }
});

test('legacy large-body parameter accepts only attachment uploads through the negotiated session',async t=>{
  const f=await issueFixture(t),secret=await credential(f);
  const legacy='2025-11-25';
  const url=new URL('/mcp?tools=all',f.base);
  const base={authorization:'Bearer '+secret,accept:'application/json, text/event-stream','content-type':'application/json'};
  const start=await fetch(url,{method:'POST',headers:base,
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:legacy,capabilities:{},clientInfo:{name:'Склад',version:'1'}}})});
  assert.equal(start.status,200);
  const h={...base,'mcp-protocol-version':legacy,'mcp-session-id':start.headers.get('mcp-session-id')!};
  const body=(method:string,params:Record<string,unknown>={})=>JSON.stringify({jsonrpc:'2.0',id:2,method,params});
  const send=(raw:string)=>fetch(url,{method:'POST',headers:h,body:raw});
  const {key}=await response<{key:string}>(await f.request(f.member,f.list,'POST',{title:'Фото приёмки'}),201);
  const upload=body('tools/call',{name:'uploadAttachmentToIssue',arguments:{
    issueKey:key,filename:'накладная.txt',contentBase64:Buffer.alloc(800*1024,32).toString('base64')}});
  assert.equal((await send(upload)).status,413);
  url.searchParams.set('upload','attachment');
  assert.equal((await send(body('tools/list'))).status,400);
  const done=await response<{result:{structuredContent:{data:{uploaded:boolean}}}}>(await send(upload),200);
  assert.equal(done.result.structuredContent.data.uploaded,true);
});

test('an announced upload checks its write scope before reading any content',async t=>{
  const f=await issueFixture(t);
  const {secret}=await response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{name:'Просмотр',scopes:['read']}),201);
  const name='uploadAttachmentToIssue';
  const req=httpRequest(new URL('/mcp?tools=all',f.base),{method:'POST',
    headers:{...headers(secret,'tools/call'),'mcp-name':name,'content-length':'2048'}});
  try{
    const result=new Promise<{status:number;challenge:string|undefined}>((resolve,reject)=>{
      req.on('error',reject).on('response',res=>{res.resume();resolve({status:res.statusCode!,challenge:res.headers['www-authenticate']});});
      req.setTimeout(3000,()=>req.destroy(Error('scope check waited for the body')));
    });
    req.flushHeaders();
    const reply=await result;
    assert.equal(reply.status,403);
    assert.match(reply.challenge??'',/error="insufficient_scope".*scope="write"/);
  }finally{req.destroy();}
});

test('the stream reader allocates no body buffer for a rejected length and at most one MiB for chunked overflow',async t=>{
  const {readMcpBody,rpcBodyLimit}=await import('../src/modules/mcp/request-body');
  for(const declared of [true,false]){
    const req=new IncomingMessage(new Socket());
    if(declared) req.headers['content-length']=String(rpcBodyLimit+1);
    const fragment=Buffer.alloc(1024,32);
    // Count only allocations made while delivering these chunks synchronously.
    const allocate=t.mock.method(Buffer,'allocUnsafe');
    let reading:Promise<unknown>;
    let bytes=0;
    try{
      reading=readMcpBody(req,rpcBodyLimit);
      if(!declared){
        for(let offset=0;offset<rpcBodyLimit;offset+=fragment.length) req.emit('data',fragment);
        req.emit('data',fragment.subarray(0,1));
      }
      bytes=allocate.mock.calls.reduce((total,call)=>total+call.arguments[0],0);
    }finally{allocate.mock.restore();}
    await assert.rejects(reading!,{status:413});
    if(declared) assert.equal(bytes,0);
    else assert.ok(bytes<=rpcBodyLimit,'ordinary reader allocated '+bytes+' bytes');
    t.diagnostic('Body buffer bytes allocated for '+(declared?'declared':'chunked')+' overflow: '+bytes);
    req.destroy();
  }
});
