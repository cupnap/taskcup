import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {RequestMethod, type INestApplication} from '@nestjs/common';
import {HEADERS_METADATA, METHOD_METADATA, PATH_METADATA, RESPONSE_PASSTHROUGH_METADATA, ROUTE_ARGS_METADATA, SSE_METADATA} from '@nestjs/common/constants';
import {RouteParamtypes} from '@nestjs/common/enums/route-paramtypes.enum';
import {DiscoveryService, MetadataScanner} from '@nestjs/core';
import {actionRules, idSchema} from '@taskcup/shared';
import {fixedReadQuota, hasManualReadQuota, isApiLimitRecovery, skipsReadOnHead} from '../src/core/api-admission';
import {apiMediaKey, apiResponseMedia, apiRootServerKey, apiSchemas} from '../src/core/api-schema';
import {isReadOnlyRoute, isSessionOnly, routeAccess} from '../src/core/routes';
import {issueFixture, response} from './issues-fixture';

const capacity=1_000_000;
const issueQuery='project = SHIP';
const safeMethods=['GET','HEAD','OPTIONS'];
const paths=(target:Function):string[]=>[Reflect.getMetadata(PATH_METADATA,target) ?? ''].flat();
const jsonMedia=(type:string)=>/^application\/(?:[\w.+-]+\+)?json(?:;|$)/i.test(type);

function* registeredReads(app:INestApplication) {
  const scanner=new MetadataScanner();
  for (const {instance,metatype:controller} of app.get(DiscoveryService).getControllers()) {
    if (!instance || !controller) continue;
    for (const name of scanner.getAllMethodNames(Object.getPrototypeOf(instance))) {
      const handler=instance[name];
      const methodId:RequestMethod|undefined=Reflect.getMetadata(METHOD_METADATA,handler);
      if (methodId===undefined) continue;
      const method=RequestMethod[methodId]!;
      if (!safeMethods.includes(method) && !isReadOnlyRoute(handler)) continue;
      const access=routeAccess(handler,controller);
      assert.ok(access,controller.name+'.'+name);
      for (const prefix of paths(controller)) for (const suffix of paths(handler)) {
        const base=Reflect.getMetadata(apiRootServerKey,controller)===true ? '/' : '/api/';
        const path=(base+prefix+'/'+suffix).replace(/\/{2,}/g,'/').replace(/\/$/,'');
        yield {method,path,access,handler,controller,name};
      }
    }
  }
}

type ReadRoute=ReturnType<typeof registeredReads> extends Generator<infer R> ? R : never;

function checkRule({handler,controller,name,access}:ReadRoute) {
  if ('public' in access) return;
  const args:Record<string,unknown>=Reflect.getMetadata(ROUTE_ARGS_METADATA,controller,name) ?? {};
  const responseOwned=Object.keys(args).some(key=>key.startsWith(RouteParamtypes.RESPONSE+':')) &&
    !Reflect.getMetadata(RESPONSE_PASSTHROUGH_METADATA,controller,name);
  const media:string[]= [Reflect.getMetadata(apiMediaKey,handler) ?? 'application/json',...Object.keys(apiResponseMedia(handler))];
  const headers:{name:string;value:unknown}[]=Reflect.getMetadata(HEADERS_METADATA,handler) ?? [];
  const contentType=headers.find(header=>header.name.toLowerCase()==='content-type')?.value;
  if (typeof contentType==='string') media.push(contentType.split(';',1)[0]!);
  if (Reflect.getMetadata(SSE_METADATA,handler)) media.push('text/event-stream');
  const opaque=media.some(type=>!jsonMedia(type));
  const manual=hasManualReadQuota(handler);
  const fixed=fixedReadQuota(handler);
  if (responseOwned || opaque) assert.ok(manual || fixed,'An owned or non-JSON response must declare how it is charged');
  if (media.some(type=>['text/csv','text/event-stream'].includes(type))) assert.ok(manual,'CSV/SSE need a record count');
  assert.ok(!(manual && fixed),'A response must have only one quota rule');
}

function jsonRecords(value:unknown):number {
  if (Array.isArray(value)) return value.reduce<number>((count,item:unknown)=>{
    const record=typeof item==='object' && item!==null && !Array.isArray(item) || idSchema.safeParse(item).success;
    return count + Number(record) + jsonRecords(item);
  },0);
  if (value && typeof value==='object') return Object.entries(value).reduce((count,[key,item])=>
    count + Number(item!=null && idSchema.safeParse(key).success) + jsonRecords(item),0);
  return 0;
}

function csvRecords(value:string) {
  let quoted=false;
  let records=-1;
  for (const char of value) {
    if (char==='"') quoted=!quoted;
    if (char==='\n' && !quoted) records++;
  }
  return Math.max(0,records);
}

function returnedRecords(body:Buffer, type:string) {
  if (!body.length) return 0;
  if (type.startsWith('application/zip')) {
    const directory=body.lastIndexOf(Buffer.from([0x50,0x4b,0x05,0x06]));
    assert.ok(directory>=0,'A ZIP response must have a central directory');
    return body.readUInt16LE(directory+10);
  }
  if (type.startsWith('text/csv')) return csvRecords(body.toString('utf8'));
  if (type.startsWith('text/event-stream')) {
    const frame=body.toString('utf8').split('\n').find(line=>line.startsWith('data: '));
    assert.ok(frame,'MCP SSE response did not contain a result frame');
    const payload=JSON.parse(frame.slice(6));
    return jsonRecords(payload.result?.structuredContent?.data ?? payload.result);
  }
  if (type.startsWith('text/plain; version=0.0.4'))
    return body.toString('utf8').split('\n').filter(line=>line && !line.startsWith('#')).length;
  if (jsonMedia(type)) return jsonRecords(JSON.parse(body.toString('utf8')));
  return 0;
}

test('all registered read routes declare quota handling and real HTTP results, including HEAD, pay for returned records',async t=>{
  const previousStorage=process.env.ATTACHMENTS_DIR;
  const previousTokenLimit=process.env.TOKEN_RATE_LIMIT;
  const storage=await mkdtemp(join(tmpdir(),'taskcup-quota-test-'));
  process.env.ATTACHMENTS_DIR=storage;
  // The legacy request limit is exercised separately. This fixture visits every
  // registered route with the same credential, including a GET and HEAD pair.
  process.env.TOKEN_RATE_LIMIT='4096';
  const f=await issueFixture(t);
  t.after(async ()=>{
    if (previousStorage===undefined) delete process.env.ATTACHMENTS_DIR;
    else process.env.ATTACHMENTS_DIR=previousStorage;
    if (previousTokenLimit===undefined) delete process.env.TOKEN_RATE_LIMIT;
    else process.env.TOKEN_RATE_LIMIT=previousTokenLimit;
    await rm(storage,{recursive:true,force:true});
  });
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const issues:{key:string;id:string}[]=[];
  for (let i=1;i<=12;i++) issues.push(await response(await f.request(f.admin,f.list,'POST',{
    title:`Сверка накладной ${i}, склад № 12`,
  }),201));
  const issue=issues[0]!;
  const archived=issues.pop()!;
  await f.db.pool.query('UPDATE issues SET archived_at=clock_timestamp() WHERE id=$1',[archived.id]);
  const comment=await response<{id:string}>(await f.request(f.admin,'/issues/'+issue.key+'/comments','POST',{
    body:'Копия накладной получена',
  }),201);
  const attachments:string[]=[];
  for (const name of ['накладная.txt','лист сверки.txt']) {
    const form=new FormData();
    form.append('file',new Blob(['Номер вагона: 2641'],{type:'text/plain'}),name);
    const file=await response<{id:string}>(await fetch(f.base+'/issues/'+issue.key+'/attachments',{
      method:'POST',headers:{cookie:f.admin.cookie,origin:'http://taskcup.test','x-taskcup-request':'1'},body:form,
    }),201);
    attachments.push(file.id);
  }
  const team=await response<{id:string}>(await f.request(f.admin,'/teams','POST',{name:'Диспетчеры приёмки'}),201);
  const plan=await response<{id:string}>(await f.request(f.admin,'/plans','POST',{
    name:'План работы склада',sources:[{kind:'project',id:f.main.id}],
  }),201);
  const {rows:[exportJob]}=await f.db.pool.query<{id:string}>(`INSERT INTO observability_exports
    (owner_id,project_ids,scheduled_at,finished_at,state,row_count)
    VALUES($1,ARRAY[$2::uuid],now(),now(),'completed',$3) RETURNING id`,[f.admin.id,f.main.id,issues.length]);
  await f.db.pool.query(`INSERT INTO observability_export_issues(export_id,issue_id,source_project_id,csv_row)
    SELECT $1,id,project_id,'SHIP-'||number||',SHIP,"'||title||E'",,,,,,,,,,[]\\r\\n'
    FROM issues WHERE project_id=$2 AND archived_at IS NULL`,[exportJob!.id,f.main.id]);
  const adminToken=await response<{secret:string}>(await f.request(f.admin,'/profile/tokens','POST',{
    name:'Проверка квоты маршрутов',scopes:['read','write','system:admin'],
  }),201);
  const mcpVersion='2025-11-25';
  const mcpInit=await fetch(new URL('/mcp',f.base),{
    method:'POST',headers:{authorization:'Bearer '+adminToken.secret,'content-type':'application/json',
      accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{
      protocolVersion:mcpVersion,capabilities:{},clientInfo:{name:'Реестр квоты',version:'1'},
    }}),
  });
  const mcpSession=mcpInit.headers.get('mcp-session-id');
  await response(mcpInit,200);
  assert.ok(mcpSession,'MCP initialization must return a session id');
  async function service(name:string,scope:string) {
    const user=await response<{id:string}>(await f.request(f.admin,'/service-accounts','POST',{name}),201);
    const {secret}=await response<{secret:string}>(await f.request(f.admin,'/service-accounts/'+user.id+'/tokens','POST',{
      name,scopes:[scope],
    }),201);
    return {...user,secret};
  }
  const monitoring=await service('Сбор метрик склада','monitoring');
  const provision=await service('Каталог сотрудников склада','directory:provision');
  await f.db.pool.query(`INSERT INTO directory_sync_sources(name,provider,config,enabled,service_account_id,max_deactivation_percent)
    VALUES('Смены склада','scim','{}',true,$1,100)`,[provision.id]);
  const scimBase='urn:ietf:params:scim:schemas:core:2.0:';
  const scimWrite=(resource:string,data:object)=>fetch(f.base+'/scim/v2/'+resource,{
    method:'POST',headers:{authorization:'Bearer '+provision.secret,'content-type':'application/scim+json'},body:JSON.stringify(data),
  });
  const scimAccounts:string[]=[];
  for (const [login,name] of [['galina','Галина Векшина'],['irina','Ирина Павлова']]) {
    const {id}=await response<{id:string}>(await scimWrite('Users',{
      schemas:[scimBase+'User'],userName:login+'@example.test',displayName:name,active:true,
    }),201);
    scimAccounts.push(id);
  }
  await response(await scimWrite('Groups',{
    schemas:[scimBase+'Group'],displayName:'Приёмная смена',members:scimAccounts.map(value=>({value})),
  }),201);
  const {version}=await response<{version:number}>(await f.request(f.admin,'/admin/api-limits'),200);
  await response(await f.request(f.admin,'/admin/api-limits','PUT',{version,pointsPerHour:capacity}),200);
  const credits=async (account:string)=>(await f.db.pool.query<{credit:number}>(`SELECT credit FROM api_limit_counters
    WHERE kind='quota' AND subject=$1`,['account/'+account])).rows[0]?.credit ?? capacity;
  const params:Record<string,string>={
    projectId:f.main.id, projectKey:f.main.key, issueId:issue.id, issueKey:issue.key, jiraIssueIdOrKey:issue.key,
    commentId:comment.id,jiraCommentId:comment.id,teamId:team.id, inactiveIssueKey:archived.key,
    attachmentId:attachments[0]!,exportId:exportJob!.id,
    id:f.admin.id,userId:f.admin.id,accountId:f.admin.id,planId:plan.id,
    scimResourceType:'User',scimSchema:scimBase+'User',scimId:scimAccounts[0]!,
  };
  const emptyId=randomUUID();
  const graph={query:'{ issues(q:"'+issueQuery+'",first:20) { nodes { id title } } }'};
  const routes=[...registeredReads(f.app)];
  const jsonBodies:Record<string,unknown>={
    '/api/graphql':graph,'/api/work-graph/graphql':graph,
    '/api/query/jql/match':{issueIds:issues.map(entry=>entry.id),jqls:[issueQuery]},
    '/api/query/jql/parse':{queries:[issueQuery]},'/api/query/jql/pdcleaner':{queryStrings:[issueQuery]},
    '/api/query/jql/sanitize':{queries:[{query:issueQuery}]},
  };
  let checked=0;
  const populated=new Set<string>();
  for (const route of routes) await t.test(route.method+' '+route.path,async ()=>{
    checkRule(route);
    const {method,path,access,handler,controller}=route;
    const headers:Record<string,string>={origin:'http://taskcup.test','x-taskcup-request':'1'};
    const uri=new URL(path.replace(/([:*])(\w+)/g,(_match,_prefix,key:string)=>params[key] ?? emptyId),f.base);
    const root=Reflect.getMetadata(apiRootServerKey,controller)===true;
    const rule='public' in access ? undefined : actionRules[access.action];
    const specialized=rule?.tokenScope==='monitoring' ? monitoring : rule?.tokenScope==='directory:provision' ? provision : undefined;
    const tokenRoute=!!specialized || (root && rule && !isSessionOnly(handler,controller));
    const profile=/^\/api\/profile(?:\/|$)/.test(path);
    const session=profile && !rule?.sysadmin ? f.member : f.admin;
    if (tokenRoute) headers.authorization='Bearer '+(specialized?.secret ?? adminToken.secret);
    else if (rule) headers.cookie=session.cookie;
    const account=specialized?.id ?? session.id;
    const hypotheses=path.startsWith('/api/query/')
      ? [{q:issueQuery,columns:'key'},{q:issueQuery},{text:'накладная'},{}]
      : [{jql:issueQuery,maxResults:'20'},{format:'csv'},{},{text:'накладная'},{q:'накладная'}];
    const schema=apiSchemas(handler).query;
    const query=schema ? hypotheses.find(candidate=>schema.safeParse(candidate).success) : undefined;
    for (const [key,value] of Object.entries(query ?? {})) if (value!==undefined) uri.searchParams.set(key,value);
    const input=safeMethods.includes(method) ? undefined : jsonBodies[path] ??
      (specialized===provision ? {schemas:['urn:ietf:params:scim:api:messages:2.0:SearchRequest']} :
        /\/search(?:\/jql)?$/.test(path) && tokenRoute ? {jql:issueQuery,maxResults:20} : {});
    let body=input===undefined ? undefined : JSON.stringify(input);
    if (method==='POST' && path==='/mcp') {
      const name='searchIssuesUsingTql';
      uri.searchParams.set('tools','all');
      delete headers.origin;
      Object.assign(headers,{accept:'text/event-stream, application/json','MCP-Protocol-Version':mcpVersion,'Mcp-Session-Id':mcpSession});
      body=JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name,arguments:{tql:issueQuery,limit:20}}});
    }
    if (body!==undefined) headers['content-type']=specialized===provision ? 'application/scim+json' : 'application/json';
    const before=await credits(account);
    const reply=await fetch(uri,{method,headers,body,redirect:'manual'});
    const payload=Buffer.from(await reply.arrayBuffer());
    assert.ok(reply.status<500,'HTTP '+reply.status+' '+payload.toString('utf8').slice(0,400));
    assert.notEqual(reply.status,429,payload.toString('utf8').slice(0,400));
    const mcpRead=path==='/mcp' && method==='POST';
    if (mcpRead) assert.equal(reply.status,200,payload.toString('utf8'));
    if ('public' in access || !reply.ok) return;
    const type=reply.headers.get('content-type') ?? '';
    if (mcpRead) assert.match(type,/^text\/event-stream/);
    const records=path==='/api/plans/:planId/embed'
      ? (payload.toString('utf8').match(/<tr><td>/g) ?? []).length : returnedRecords(payload,type);
    if (mcpRead) assert.equal(records,issues.length,payload.toString('utf8').slice(0,500));
    const recovery=!tokenRoute && session===f.admin && (isApiLimitRecovery(handler) || access.action==='mfa.admin.verify' ||
      access.action==='account.self' && profile);
    if (recovery || ['api-limits.inspect','api-limits.manage'].includes(access.action)) return;
    const spent=before-await credits(account);
    assert.ok(spent>=2+records,`Returned ${records} records for ${spent} points`);
    checked++;
    if (records>0) populated.add(method+' '+path);
    if (method!=='GET') return;
    // HEAD runs the same handler without a body. It must not read the result for less.
    const beforeHead=await credits(account);
    const head=await fetch(uri,{method:'HEAD',headers,redirect:'manual'});
    assert.equal(head.status,reply.status,'HEAD '+path);
    const headSpent=beforeHead-await credits(account);
    // A route may answer HEAD from its metadata alone; then it charges no records at all.
    if (skipsReadOnHead(handler)) assert.ok(headSpent<=3,`HEAD without a read cost ${headSpent} points`);
    else assert.ok(headSpent>=2+records,`HEAD of ${records} records cost ${headSpent} points`);
  });
  t.diagnostic(`${routes.length} registered reads, ${checked} successful charged routes, ${populated.size} populated responses`);
  for (const route of ['GET /api/query/search','GET /api/projects/:projectId/issues','GET /api/query/export',
    'GET /api/users/export','GET /api/projects/:projectId/issue-ops/archive/export',
    'GET /api/admin/observability/exports/:exportId/download','GET /api/issues/:issueKey/attachments/download-all',
    'POST /api/query/jql/match','POST /api/graphql','GET /rest/api/3/search/jql','POST /mcp',
    'GET /api/metrics','GET /api/scim/v2/Groups','POST /api/scim/v2/Users/.search',
    'GET /api/admin/audit/export','GET /api/plans/:planId/export.csv','GET /api/plans/:planId/embed'])
    assert.ok(populated.has(route),route+' must return records through the registered HTTP handler');
});
