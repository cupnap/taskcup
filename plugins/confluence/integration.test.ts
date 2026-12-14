import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {test,type TestContext} from 'node:test';
import {Database,EventBus} from '../../apps/api/src/core/database.ts';
import {issueFixture,response,type IssueTestUser} from '../../apps/api/test/issues-fixture.ts';
import {createIssue,until,withWebhookEnv} from '../../apps/api/test/fixtures/webhooks.ts';

const provider=process.env.CONFLUENCE_TEST_PROVIDER;
const workspace=fileURLToPath(new URL('../../',import.meta.url));
async function port() {
  const server=createServer();
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const address=server.address();
  assert.ok(address && typeof address!=='string');
  server.close();
  return address.port;
}

async function runSidecar(t:TestContext,dbUrl:string,taskcupApi:string) {
  const servicePort=await port();
  const origin='http://127.0.0.1:'+servicePort;
  const args=['--import','tsx',fileURLToPath(new URL('./server.ts',import.meta.url))];
  const child=spawn(process.execPath,args,{cwd:workspace,stdio:['ignore','pipe','pipe'],env:{...process.env,
    CONFLUENCE_PUBLIC_ORIGIN:origin,CONFLUENCE_PORT:String(servicePort),CONFLUENCE_TASKCUP_API:taskcupApi,
    CONFLUENCE_TASKCUP_ORIGIN:'https://taskcup.example.test',CONFLUENCE_DC_URL:provider,DATABASE_URL:dbUrl,
    NODE_ENV:'test',CONFLUENCE_TEST_PROVIDER_ORIGIN:new URL(provider!).origin,
    CONFLUENCE_CLOUD_SITE:'https://confluence-cloud.example.test',CONFLUENCE_CLIENT_ID:'confluence-fixture-client',
    CONFLUENCE_CLIENT_SECRET:'confluence-fixture-client-secret',
    TSX_TSCONFIG_PATH:workspace+'apps/api/tsconfig.json',OUTBOUND_ALLOWLIST:'127.0.0.1,confluence-fixture',
  }});
  let output='';
  child.stderr.on('data',chunk=>{output+=String(chunk);});
  child.stdout.on('data',chunk=>{output+=String(chunk);});
  const stopped=once(child,'exit');
  t.after(async ()=>{if (child.exitCode===null) child.kill('SIGTERM');await stopped;});
  await until(async ()=>{
    if (child.exitCode!==null) assert.fail(output);
    const reply=await fetch(origin+'/health').catch(()=>null);
    return reply?.status===204 || undefined;
  },'Confluence sidecar online',10000);
  return origin;
}

function archive(manifest:unknown) {
  const command=[
    'import io, sys, zipfile',
    'data=io.BytesIO()',
    'with zipfile.ZipFile(data,"w") as archive:',
    '  archive.writestr("manifest.json",sys.stdin.read())',
    'sys.stdout.buffer.write(data.getvalue())',
  ].join('\n');
  const form=new FormData();
  const bytes=execFileSync('python3',['-c',command],{input:JSON.stringify(manifest)});
  form.set('file',new Blob([Uint8Array.from(bytes)],{type:'application/zip'}),'confluence.zip');
  return form;
}

type Module = {installationId:string;bridgeGrant:string};
type Job = {id:string;status:string;result:{id:string;title:string;url:string}|null;errorCode:string|null};
test('Confluence archive installs, handles Cloud 3LO and Data Center PAT, resumes writes and respects revocation', {skip:!provider},async t=>{
  withWebhookEnv(t);
  const dbUrl=new URL(process.env.DATABASE_URL!);
  const dbName='confluence_case_'+randomUUID().replaceAll('-','');
  const admin=new Database(new EventBus()).pool;
  await admin.query('CREATE DATABASE '+dbName);
  dbUrl.pathname='/'+dbName;
  const f=await issueFixture(t);
  t.after(async ()=>{
    await admin.query('DROP DATABASE '+dbName+' WITH (FORCE)');
    await admin.end();
  });
  const satellite=await f.project('RAMP',f.admin);
  const origin=await runSidecar(t,dbUrl.href,f.base);
  const taskcupDatabase=process.env.DATABASE_URL!;
  process.env.DATABASE_URL=dbUrl.href;
  const local=new Database(new EventBus()).pool;
  process.env.DATABASE_URL=taskcupDatabase;
  t.after(()=>local.end());
  const manifest=JSON.parse(await readFile(new URL('./taskcup/manifest.json',import.meta.url),'utf8'));
  manifest.baseUrl=origin;
  const upload=await response<{archiveId:string;manifest:unknown}>(await fetch(f.base+'/admin/plugins/archives',{
    method:'POST',headers:{cookie:f.admin.cookie,origin:'http://taskcup.test','x-taskcup-request':'1'},body:archive(manifest),
  }),201);
  const installation=await response<{id:string}>(await f.request(f.admin,'/admin/plugins','POST',{
    ...upload,consent:true,projectIds:[f.main.id,satellite.id],
  }),202);
  await until(async ()=> (await response<{status:string}>(await f.request(f.admin,'/admin/plugins/operations/'+installation.id),200)).status==='done'||undefined,
    'Confluence archive activated');
  const item=await createIssue(f,'Перенос <поставки>',{description:'Документы & отгрузка <этапа>'});
  const issueQuery='/plugins/modules?slot=issue.related&projectId='+f.main.id+'&issueId='+item.id;
  const projectQuery='/plugins/modules?slot=project.pages&projectId='+f.main.id;
  const visible=async (actor:IssueTestUser,path:string) => {
    const page=await response<{items:Module[]}>(await f.request(actor,path),200);
    assert.equal(page.items.length,1);
    return page.items[0]!;
  };
  async function ticket(actor:IssueTestUser,module:Module,operation:string) {
    return fetch(f.base+'/plugins/remote/'+module.installationId,{method:'POST',
      headers:{cookie:actor.cookie,origin:'http://taskcup.test','x-taskcup-request':'1','x-taskcup-plugin-grant':module.bridgeGrant,'content-type':'application/json'},
      body:JSON.stringify({operation})});
  }
  async function call(actor:IssueTestUser,module:Module,operation:string,body:object={}) {
    const bridge=await response<{url:string;token:string}>(await ticket(actor,module,operation),200);
    assert.equal(new URL(bridge.url).origin,origin);
    return fetch(bridge.url,{method:'POST',headers:{origin:'null',authorization:'Bearer '+bridge.token,
      'content-type':'application/json'},body:JSON.stringify(body)});
  }
  async function status(actor:IssueTestUser,module:Module,id:string) {
    await delay(100);
    return response<Job>(await call(actor,module,'jobs.status',{id}),200);
  }
  const issueModule=await visible(f.admin,issueQuery);
  const viewerModule=await visible(f.viewer,issueQuery);
  await response(await f.request(f.outsider,issueQuery),404);
  const credential='confluence_fixture_'+randomUUID().replaceAll('-','');
  const connected=await response<{edition:string}>(await call(f.admin,issueModule,'connection.pat',{token:credential,expectedRevision:null}),200);
  assert.deepEqual(connected,{edition:'data-center'});
  await response(await call(f.admin,issueModule,'connection.disconnect',{expectedRevision:null}),409);
  const spaces=await response<{items:{id:string;key:string;name:string}[]}>(await call(f.admin,issueModule,'spaces.list'),200);
  assert.deepEqual(spaces.items,[{id:'123456',key:'BOOK',name:'Логистика'}]);
  await response(await call(f.viewer,viewerModule,'spaces.list'),401);
  const title='Потерян ответ '+randomUUID();
  const payload={id:randomUUID(),issueKey:item.key,title,space:'BOOK',template:'brief'};
  await response(await call(f.viewer,viewerModule,'pages.create',payload),403);
  await response(await call(f.admin,issueModule,'pages.create',{...payload,id:'мусор'}),400);
  await response(await call(f.admin,issueModule,'pages.create',payload),202);
  const job=await until(async ()=>{
    const state=await status(f.admin,issueModule,payload.id);
    assert.notEqual(state.status,'failed',state.errorCode??undefined);
    return state.result??undefined;
  },'provider write recovered');
  assert.equal(job.title,title);
  const delivery=await local.query<{attempts:number}>('SELECT attempts FROM confluence_jobs WHERE id=$1',[payload.id]);
  assert.equal(delivery.rows[0]?.attempts,2);

  // The same operator can publish in another project while the first project's worker lease is held.
  const second=await response<{id:string;key:string}>(await f.request(f.admin,'/projects/'+satellite.id+'/issues','POST',{
    title:'Памятка для дежурной смены',
  }),201);
  const secondModule=await visible(f.admin,'/plugins/modules?slot=issue.related&projectId='+satellite.id+'&issueId='+second.id);
  const secondPayload={id:randomUUID(),issueKey:second.key,title:'Отдельная очередь '+randomUUID(),space:'BOOK',template:'brief'};
  const blocked=randomUUID();
  await local.query(`INSERT INTO confluence_jobs(id,installation_id,user_id,project_id,issue_id,revision,input,lease,ready_at)
    SELECT $2,installation_id,user_id,project_id,issue_id,revision,'{}',gen_random_uuid(),now()+interval '2 minutes'
    FROM confluence_jobs WHERE id=$1`,[payload.id,blocked]);
  try {
    await response(await call(f.admin,secondModule,'pages.create',secondPayload),202);
    await until(async()=> (await status(f.admin,secondModule,secondPayload.id)).status==='completed'||undefined,
      'another project publishes while the first lease is held',12000);
    assert.equal((await local.query('SELECT status FROM confluence_jobs WHERE id=$1',[blocked])).rows[0]?.status,'pending');
  } finally {
    await local.query('DELETE FROM confluence_jobs WHERE id=$1',[blocked]);
  }

  const mentions=await response<{items:{id:string}[]}>(await call(f.admin,issueModule,'pages.mentions',{issueKey:item.key}),200);
  assert.deepEqual(mentions.items.map(page=>page.id),[job.id]);
  const page=await response<{storage:string}>(await call(f.admin,issueModule,'pages.read',{pageId:job.id}),200);
  const dcLink=new URL(job.url);
  const dcContext=dcLink.pathname.replace(/\/pages\/viewpage\.action$/,'');
  const dcPretty=dcLink.origin+dcContext+'/display/BOOK/'+encodeURIComponent(payload.title).replaceAll('%20','+');
  await t.test('Data Center pretty and numeric URLs preview the saved page',async()=>{
    assert.deepEqual(await response(await call(f.admin,issueModule,'pages.read',{pageId:dcPretty}),200),page);
    assert.deepEqual(await response(await call(f.admin,issueModule,'pages.read',{pageId:dcLink.href}),200),page);
  });
  assert.match(page.storage,/Документы &amp; отгрузка &lt;этапа&gt;/);
  assert.doesNotMatch(page.storage,/Taskcup operation:/);
  const inaccessible=await response(await call(f.admin,issueModule,'pages.read',{pageId:'403'}),404);
  assert.deepEqual(await response(await call(f.admin,issueModule,'pages.read',{pageId:'404'}),404),inaccessible);
  await response(await call(f.viewer,viewerModule,'connection.pat',{
    token:'confluence_fixture_'+randomUUID().replaceAll('-',''),expectedRevision:null,
  }),200);
  assert.deepEqual(await response(await call(f.viewer,viewerModule,'pages.read',{pageId:job.id}),404),inaccessible);
  assert.ok(!JSON.stringify({spaces,page,mentions}).includes(credential));
  const projectModule=await visible(f.admin,projectQuery);
  const version=await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/versions','POST',{name:'Поставка 11.7'}),201);
  const {content:notes}=await response<{format:string;content:string}>(await f.request(f.admin,
    '/projects/'+f.main.id+'/versions/'+version.id+'/notes?format=text'),200);
  const publication={id:randomUUID(),versionId:version.id,title:'Заметки '+randomUUID(),space:'BOOK',notes};
  await response(await call(f.admin,projectModule,'release.publish',publication),202);
  const releaseNotes=await until(async ()=>{
    const row=await status(f.admin,projectModule,publication.id);
    assert.notEqual(row.status,'failed',row.errorCode??undefined);
    return row.result??undefined;
  },'release notes published');
  const releasePage=await response<{storage:string}>(await call(f.admin,issueModule,'pages.read',{pageId:releaseNotes.id}),200);
  assert.match(releasePage.storage,/<p>Поставка 11\.7<\/p>/);

  const memberModule=await visible(f.member,issueQuery);
  await response(await call(f.member,memberModule,'connection.pat',{token:'confluence_fixture_member_token',expectedRevision:null}),200);
  const queued={...payload,id:randomUUID(),title:'Проверка отзыва доступа '+randomUUID()};
  await response(await call(f.member,memberModule,'pages.create',queued),202);
  await until(async ()=>{
    const {rows:[row]}=await local.query<{attempts:number;status:string;error_code:string|null;lease:string|null}>(
      'SELECT attempts,status,error_code,lease FROM confluence_jobs WHERE id=$1',[queued.id]);
    return (row?.attempts===1 && row.status==='pending' && row.error_code==='CONFLUENCE_UNAVAILABLE' && row.lease===null)||undefined;
  },'provider unavailable before author permission changes');
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[f.main.id,f.member.id]);
  await until(async ()=>{
    const {rows:[row]}=await local.query<{status:string;error_code:string;result:unknown}>(
      'SELECT status,error_code,result FROM confluence_jobs WHERE id=$1',[queued.id]);
    if (row?.status!=='failed') return undefined;
    assert.equal(row.error_code,'NOT_FOUND');
    assert.equal(row.result,null);
    return true;
  },'revoked author cannot publish the queued page');

  const {revision}=await response<{revision:string}>(await call(f.admin,issueModule,'connection.status'),200);
  const consent=await response<{path:string}>(await call(f.admin,issueModule,'connection.oauth',{expectedRevision:revision}),200);
  const start=await fetch(origin+consent.path,{redirect:'manual'});
  assert.equal(start.status,303);
  const authLocation=start.headers.get('location')!;
  assert.equal(new URL(authLocation).origin,new URL(provider!).origin);
  const cookie=start.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie?.startsWith('confluence_oauth_browser='));
  const providerRedirect=await fetch(authLocation,{redirect:'manual'});
  assert.equal(providerRedirect.status,303);
  const callback=providerRedirect.headers.get('location')!;
  assert.equal(new URL(callback).origin,origin);
  assert.equal((await fetch(callback,{headers:{cookie:cookie!}})).status,200);
  await response(await fetch(callback,{headers:{cookie:cookie!}}),404);
  const connectedCloud=await response<{edition:string}>(await call(f.admin,issueModule,'connection.status'),200);
  assert.equal(connectedCloud.edition,'cloud');
  const cloudSpaces=await response<{items:{id:string}[]}>(await call(f.admin,issueModule,'spaces.list'),200);
  const cloudPublication={...payload,id:randomUUID(),space:cloudSpaces.items[0]!.id,title:'Потерян ответ Cloud '+randomUUID()};
  await response(await call(f.admin,issueModule,'pages.create',cloudPublication),202);
  const cloudPage=await until(async ()=>{
    const row=await status(f.admin,issueModule,cloudPublication.id);
    assert.notEqual(row.status,'failed',row.errorCode??undefined);
    return row.result??undefined;
  },'Cloud publication recovers after the provider stores the page and drops its response');
  assert.equal(new URL(cloudPage.url).hostname,'confluence-cloud.example.test');
  const cloudPreview=await response(await call(f.admin,issueModule,'pages.read',{pageId:cloudPage.url}),200);
  const cloudPretty=new URL('/wiki/spaces/BOOK/pages/'+cloudPage.id+'/'+encodeURIComponent(cloudPublication.title),cloudPage.url);
  assert.deepEqual(await response(await call(f.admin,issueModule,'pages.read',{pageId:cloudPretty.href}),200),cloudPreview);
  const cloudMentions=await response<{items:{id:string}[]}>(await call(f.admin,issueModule,'pages.mentions',{issueKey:item.key}),200);
  assert.deepEqual(cloudMentions.items.map(page=>page.id),[cloudPage.id]);

  const issued=await response<{url:string;token:string}>(await ticket(f.admin,issueModule,'pages.read'),200);
  const disabling=await response<{id:string}>(await f.request(f.admin,'/admin/plugins/confluence','PATCH',{enabled:false}),202);
  await response(await fetch(issued.url,{method:'POST',headers:{origin:'null',authorization:'Bearer '+issued.token,'content-type':'application/json'},
    body:JSON.stringify({pageId:job.id})}),404);
  await until(async ()=> (await response<{status:string}>(await f.request(f.admin,'/admin/plugins/operations/'+disabling.id),200)).status==='done'||undefined,
    'Confluence disabled');
  const removing=await response<{id:string}>(await f.request(f.admin,'/admin/plugins/confluence','DELETE',{confirm:true}),202);
  const remaining=await response<{items:Module[]}>(await f.request(f.admin,issueQuery),200);
  assert.deepEqual(remaining.items,[]);
  await until(async ()=> (await response<{status:string}>(await f.request(f.admin,'/admin/plugins/operations/'+removing.id),200)).status==='done'||undefined,
    'Confluence removed');
  const residue=await local.query(`SELECT 1 FROM confluence_installations UNION ALL
    SELECT 1 FROM integration_secrets WHERE namespace IN ('confluence-install','confluence-user','confluence-job')`);
  assert.equal(residue.rowCount,0);
});
