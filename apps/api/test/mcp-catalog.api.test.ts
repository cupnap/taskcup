import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import {Logger} from '@nestjs/common';
import {DatabaseError} from 'pg';
import {IssueReader} from '../src/modules/issues';
import {issueFixture,response} from './issues-fixture';

type Fixture=Awaited<ReturnType<typeof issueFixture>>;
const version='2026-07-28';
async function rpcClient(f:Fixture,scopes:string[]){
  const {secret}=await response<{secret:string}>(await f.request(f.admin,'/profile/tokens','POST',{name:'Сверка поставки',scopes}),201);
  const _meta={'io.modelcontextprotocol/protocolVersion':version,'io.modelcontextprotocol/clientCapabilities':{}};
  function post(method:string,params:Record<string,unknown>,flat:boolean){
    return fetch(new URL(flat?'/mcp?tools=all':'/mcp',f.base),{method:'POST',headers:{
      authorization:'Bearer '+secret,accept:'application/json, text/event-stream','content-type':'application/json',
      'mcp-protocol-version':version,'mcp-method':method,...(method==='tools/call' && {'mcp-name':String(params.name)}),
    },body:JSON.stringify({jsonrpc:'2.0',id:1,method,params:{...params,_meta}})});
  }
  return {
    call:(name:string,args:unknown,flat=true)=>post('tools/call',{name,arguments:args},flat),
    async list(flat=true){
      type Tool={name:string;description:string;annotations:{readOnlyHint:boolean;destructiveHint:boolean;idempotentHint:boolean}};
      const tools:Tool[]=[];
      let cursor:string|undefined;
      do{
        const page=await response<{result:{tools:Tool[];nextCursor?:string}}>(await post('tools/list',cursor?{cursor}:{},flat),200);
        tools.push(...page.result.tools);
        cursor=page.result.nextCursor;
      }while(cursor);
      return tools;
    },
  };
}

test('MCP lists operation names and rejects unknown ones',async t=>{
  const f=await issueFixture(t);
  const rpc=await rpcClient(f,['read']);
  const names=(await rpc.list()).map(tool=>tool.name);
  assert.ok(names.includes('getIssue'));
  assert.ok(names.includes('searchIssuesUsingTql'));
  assert.ok(names.includes('getWorkGraphContext'));
  for(const name of ['getIssueByName','searchIssuesUsingSql']){
    const direct=await response<{error:{code:number;message:string}}>(await rpc.call(name,{}),400);
    assert.deepEqual(direct.error,{code:-32602,message:'Unknown tool'});
    const nested=await response<{error:{code:number;message:string}}>(await rpc.call('executeRead',{tool:name},false),400);
    assert.deepEqual(nested.error,{code:-32602,message:'Unknown tool'});
  }
});

test('MCP preference editor advertises immediate application on open devices',async t=>{
  const f=await issueFixture(t);
  const tools=await (await rpcClient(f,['write'])).list();
  const editor=tools.find(tool=>tool.name==='editMyPreferences');
  assert.ok(editor);
  assert.match(editor.description,/apply immediately on every device/);
});

test('every MCP tool advertises its read, destructive and idempotent behavior',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await f.db.pool.query("UPDATE mcp_settings SET groups='{read,search,write,delete,manage}'");
  const rpc=await rpcClient(f,['read','write','project:admin','system:admin']);
  // Rows group tools by (readOnlyHint, destructiveHint, idempotentHint).
  const expected:[boolean,boolean,boolean,string[]][]=[
    [true,false,true,[
      'discover','executeRead','downloadIssueAttachment','getBoard','getBoardSprints','getDashboards','getEntityProperty',
      'getFilters','getIssue','getIssueAttachments','getIssueChildren','getIssueDevelopment','getIssueDevelopmentItems',
      'getIssueLinks','getIssueParent','getIssueWatchState','getIssueWorklogs','getMyPreferences','getTeam','getProject','getProjectBoards','getProjectComponents',
      'getProjectFields','getProjectIssueTypesMetadata','getProjectStatuses','getProjectVersions','getProjectWorkflow',
      'getVisibleProjectsList','listIssueChangelogs','listIssueComments','listIssueLinkTypes','listIssueRemoteIssueLinks',
      'listIssueTransitions','lookupTeams','searchIssuesUsingTql',
      'getWorkGraphContext','searchTaskcupWork','getTaskcupSemanticSearch','getTaskcupProjectAgent','listTaskcupProjectAgents',
    ]],
    [true,false,false,['searchTaskcupSemantically']],
    [false,false,false,[
      'addCommentToIssue','addWorklogToIssue','createBoard','createComponent','createIssue','createIssueLink','createProject',
      'createSprint','createVersion','uploadAttachmentToIssue',
    ]],
    // A preference change sets absolute values, so replaying it leaves the same profile.
    [false,false,true,['editMyPreferences']],
    // Updates to project, component, version and sprint metadata publish a fresh change event on each replay.
    // Edits can run workflow post-functions; an edit is more general than setting a single field.
    [false,true,false,['addOrEditIssueComment','createIssueRemoteIssueLink','executeWrite','editIssue','transitionIssue',
      'updateComponent','updateProject','updateSprint','updateVersion']],
    [false,true,true,[
      'completeSprint','convertIssueHierarchy','deleteComment','deleteIssue','deleteIssueAttachment','deleteIssueLink',
      'editEntityProperty','executeDestructive','setIssueParent','startSprint','updateBoard',
      'watchIssue',
    ]],
  ];
  const inventory=[...await rpc.list(),...await rpc.list(false)];
  const entries=inventory.map(({name,annotations:a})=>[name,[a.readOnlyHint,a.destructiveHint,a.idempotentHint]]);
  assert.deepEqual(Object.fromEntries(entries),Object.fromEntries(expected.flatMap(([r,d,i,names])=>names.map(name=>[name,[r,d,i]]))));
});

test('MCP scope challenges identify the missing permission in both catalogs and keep disabled tools hidden',async t=>{
  const f=await issueFixture(t);
  const rpc=await rpcClient(f,['read']);
  assert.ok(!(await rpc.list()).some(tool=>tool.name==='createIssue'));
  assert.ok(!(await rpc.list(false)).some(tool=>tool.name==='executeWrite'));
  for(const flat of [true,false]){
    const args={projectId:f.main.id,title:'Проверка доступа'};
    const res=flat?await rpc.call('createIssue',args):await rpc.call('executeWrite',{tool:'createIssue',arguments:args},false);
    assert.equal(res.status,403);
    assert.match(res.headers.get('www-authenticate')??'',/^Bearer .*error="insufficient_scope"/);
    assert.match(res.headers.get('www-authenticate')??'',/scope="write"/);
    assert.match(res.headers.get('www-authenticate')??'',/resource_metadata="http:\/\/taskcup\.test\/\.well-known\/oauth-protected-resource\/mcp"/);
  }
  const disabled=await rpc.call('deleteIssue',{issueKey:'SHIP-109'});
  assert.equal(disabled.status,400);
  assert.equal(disabled.headers.has('www-authenticate'),false);
});

test('MCP tool argument diagnostics name the invalid field in structured and text results',async t=>{
  const f=await issueFixture(t);
  const rpc=await rpcClient(f,['write']);
  const result=await response<{result:{content:{text:string}[];structuredContent:{error:{status:number;details:{path:string[];message:string}[]}}}}>(
    await rpc.call('createIssue',{projectId:f.main.id,title:42}),200);
  const {error}=result.result.structuredContent;
  assert.equal(error.status,400);
  const issue=error.details.find(detail=>detail.path.join('.')==='title');
  assert.ok(issue?.message.includes('string'));
  assert.match(result.result.content[0]!.text,/title/);
  const badKey=await response<typeof result>(await rpc.call('editIssue',{issueKey:'не ключ',fields:{title:'Правка'}}),200);
  assert.deepEqual(badKey.result.structuredContent.error.details[0]?.path,['issueKey']);
  const malformed=await response<{error:{data:{details:{path:string[];message:string}[]}}}>(await rpc.call('createIssue',[]),400);
  assert.deepEqual(malformed.error.data.details[0]?.path,['arguments']);
});

test('MCP classifies transaction conflicts, logs server errors and keeps diagnostics private',async t=>{
  const f=await issueFixture(t);
  const rpc=await rpcClient(f,['read']);
  const {key}=await response<{key:string}>(await f.request(f.admin,f.list,'POST',{title:'Проверить ошибку'}),201);
  const logger=t.mock.method(Logger,'error',()=>{});
  const confidential='Закрытая строка из ответа базы';
  const reader=f.app.get(IssueReader);
  let fault:Error=new TypeError(confidential);
  t.mock.method(reader,'detail',async()=>{throw fault;});
  for(const [code,status] of [['40001',409],['40P01',409],['57014',503],[undefined,500]] as const){
    fault=code?Object.assign(new DatabaseError(confidential,0,'error'),{code}):new TypeError(confidential);
    const r=await response<{result:{isError:boolean;structuredContent:{error:{status:number}}}}>(await rpc.call('getIssue',{issueKey:key}),200);
    assert.equal(r.result.isError,true);
    assert.equal(r.result.structuredContent.error.status,status);
    assert.ok(!JSON.stringify(r).includes(confidential));
  }
  const calls=logger.mock.calls.map(c=>JSON.stringify(c.arguments));
  assert.equal(calls.length,2);
  assert.ok(calls[0]!.includes('57014'));
  assert.ok(calls[1]!.includes('TypeError') && calls[1]!.includes('apps/api/test/mcp-catalog'));
  assert.ok(calls.every(row=>!row.includes(confidential)));
});

test('MCP downloads a five MiB attachment in verified one MiB base64 pages',async t=>{
  const f=await issueFixture(t);
  const rpc=await rpcClient(f,['read']);
  const {key}=await response<{key:string}>(await f.request(f.admin,f.list,'POST',{title:'Документы отгрузки'}),201);
  const data=randomBytes(5*1024*1024);
  const form=new FormData();
  form.append('file',new Blob([Uint8Array.from(data)]),'отгрузка.bin');
  const {id}=await response<{id:string}>(await fetch(f.base+'/issues/'+key+'/attachments',{method:'POST',body:form,
    headers:{cookie:f.admin.cookie,origin:'http://taskcup.test','x-taskcup-request':'1'}}),201);
  type Chunk={contentBase64:string;offset:number;nextOffset:number|null};
  let offset=0;
  while(offset<data.length){
    const r=await response<{result:{structuredContent:{data:Chunk;truncated:boolean};content:{text:string}[]}}>(
      await rpc.call('downloadIssueAttachment',{issueKey:key,attachmentId:id,offset}),200);
    const body=r.result.structuredContent;
    const end=Math.min(offset+768*1024,data.length);
    assert.equal(body.truncated,false);
    assert.equal(body.data.offset,offset);
    assert.equal(body.data.contentBase64.length,4*Math.ceil((end-offset)/3));
    assert.equal(body.data.contentBase64,data.subarray(offset,end).toString('base64'));
    assert.deepEqual(JSON.parse(r.result.content[0]!.text),body);
    assert.equal(body.data.nextOffset,end===data.length?null:end);
    offset=end;
  }
});
