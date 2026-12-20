import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {test,type TestContext} from 'node:test';
import {peerFixedSiteBases,sourceWritebackProviders} from '@taskcup/shared';
import {OutboundClient} from '../src/core/outbound';
import type {ProjectSource,SourceIssueIdentity,SourceItem} from '../src/modules/peer-sync/project-source';
import {withinRecoveryBudget} from '../src/modules/peer-sync/project-recovery-budget';
import {ProjectSources} from '../src/modules/peer-sync/project-sources';
import {ProjectSourceRegistry} from '../src/modules/peer-sync/providers/project-registry';
import {PeerSyncStore} from '../src/modules/peer-sync/sync-store';
import {refill,upgrade} from './fixtures/project-recovery';
import {detailFixture} from './fixtures/project-source-details';
import * as redmine from './fixtures/project-source-redmine';
import {apiKey} from './fixtures/project-source-trello';
import {passFixture} from './fixtures/project-sync-pass';
import {withWebhookEnv} from './fixtures/webhooks';
import {response} from './issues-fixture';

type Provider=typeof sourceWritebackProviders[number];
async function connected(t:TestContext,provider:Provider,baseUrl:string,remoteProject:string,token:string) {
  const credential={kind:'token' as const,token,...provider==='trello'&&{apiKey}};
  const f=await passFixture(t,{} as ProjectSource,{provider,name:'Warehouse',remoteProject,credential,
    baseUrl:provider==='asana'||provider==='clickup'?peerFixedSiteBases[provider]:'https://warehouse.example'});
  const config=await f.app.get(PeerSyncStore).configuration(f.db.pool,f.site.id);
  // Every call connects anew, so nothing is cached between the pages.
  return {f,connect:()=>f.app.get(ProjectSourceRegistry).connect({id:f.site.id,projectId:f.main.id,
    baseUrl,provider,version:1,available:true,oauthPeerId:null},config!,credential,new AbortController().signal)};
}

// Loses the receipts of a finished import, as if an older version had never read the details, and recovers them.
async function recovered(t:TestContext,provider:Provider,baseUrl:string,remoteProject:string,token:string) {
  const {f,connect}=await connected(t,provider,baseUrl,remoteProject,token);
  t.mock.method(ProjectSources.prototype,'connect',connect);
  await response(await f.request(f.admin,f.path+'/start','POST',{remoteProject,confirmUnrestricted:true,
    mapping:{types:{},statuses:{},priorities:{},people:{}}}),200);
  await f.idle();
  const receipts=async()=>(await f.db.pool.query("SELECT kind||' '||remote_id AS id FROM peer_sync_items WHERE origin='remote' ORDER BY 1")).rows.map(r=>r.id);
  const before=await receipts();
  await f.control('pause');
  await f.db.pool.query('DELETE FROM peer_sync_items');
  await f.db.pool.query(await upgrade());
  await f.control('resume');
  await f.idle();
  for (let i=0;i<6;i++) {
    await refill(f);
    await f.wake();
    await f.idle();
  }
  assert.equal((await f.db.pool.query('SELECT FROM peer_project_recovery_pages')).rowCount,0);
  return {before,after:await receipts()};
}

// The milliseconds one request takes from the recovery of each source when its replies name no limit.
const prices:Record<Provider,number>={github:6000,trello:600,'azure-devops':2000,linear:2880,youtrack:1000,monday:1_728_000,
  redmine:1000,gitlab:6000,clickup:1200,asana:1200};
for (const provider of sourceWritebackProviders) test(provider+' reads every page whole within one untouched allowance and pays for each request',async t=>{
  withWebhookEnv(t);
  const [baseUrl,remoteProject,token]=await detailFixture(t,provider);
  const {f,connect}=await connected(t,provider,baseUrl,remoteProject,token);
  const first=await connect(),project=(await first.projects(null)).items.find(p=>p.id===remoteProject)!;
  const issues=(await first.issues(project,{page:null,watermark:null},{projectKey:project.key})).items.filter(i=>i.availability==='available');
  let sent=0;
  for (const name of ['request','download'] as const) {
    const send=OutboundClient.prototype[name] as (...args:unknown[])=>Promise<{headers:object}>;
    // Limits that the replies advertise have tests of their own.
    t.mock.method(OutboundClient.prototype,name,async function(this:OutboundClient,...args:unknown[]) {
      sent++;
      return {...await send.apply(this,args),headers:{}};
    } as never);
  }
  const read=async(issue:SourceIssueIdentity,kind:SourceItem['kind'])=>{
    const source=await connect(),page=await source.details(project,issue,kind,null,{projectKey:project.key}),files:string[]=[];
    let batch=page.attachmentBatch;
    for (const item of page.items) if (item.kind==='attachment' && !item.restricted) {
      batch??=await source.beginAttachments?.(project,issue,{projectKey:project.key});
      const bytes=batch?await batch.read(item.id,1e6):await source.attachment(project,issue,item.id,1e6);
      for await (const _chunk of bytes) if (!files.includes(item.id)) files.push(item.id);
    }
    if (files.length) await batch?.verify(()=>{},()=>{});
    return {items:page.items.map(item=>item.id),files,next:page.next};
  };
  let pages=0;
  for (const issue of issues) for (const kind of ['comment','attachment','worklog'] as const) {
    if (!issue[kind==='comment'?'comments':kind==='worklog'?'worklogs':'attachments']) continue;
    sent=0;
    const plain=await read(issue,kind),requests=sent;
    await f.db.pool.query('DELETE FROM peer_project_recovery_limits');
    sent=0;
    let metered:typeof plain|undefined;
    const before=Date.now();
    assert.equal(await withinRecoveryBudget(f.db,{source:f.site.id,provider},async()=>{metered=await read(issue,kind);}),true);
    assert.deepEqual(metered,plain,kind);
    assert.equal(sent,requests,kind);
    const {rows:[{spent}]}=await f.db.pool.query('SELECT extract(epoch FROM next_at)::float8*1000-$1 AS spent FROM peer_project_recovery_limits',[before]);
    const price=prices[provider]*requests;
    assert.ok(spent>=price-50 && spent<=price+5000,kind+': '+requests+' requests cost '+spent);
    pages++;
  }
  assert.ok(pages);
});

for (const provider of sourceWritebackProviders) test(provider+' recovery brings back every detail of the first import',async t=>{
  withWebhookEnv(t);
  const [baseUrl,remoteProject,token]=await detailFixture(t,provider);
  const {before,after}=await recovered(t,provider,baseUrl,remoteProject,token);
  assert.ok(before.length);
  assert.deepEqual(after,before);
});

test('recovery brings back all files of a Redmine issue with more files than one turn takes',async t=>{
  withWebhookEnv(t);
  const {base,state}=await redmine.redmineFixture(t);
  state.edits.set(101,{attachments:Array.from({length:8},(_,i)=>({...redmine.upload,id:31+i,filename:'waybill-'+i+'.txt'}))});
  t.mock.method(OutboundClient.prototype,'download',async()=>({status:200,headers:{},stream:Readable.from([Buffer.from(state.body)])}));
  const {before,after}=await recovered(t,'redmine',base,redmine.sourceProject.id,'fixture-key');
  assert.equal(after.filter(id=>id.startsWith('attachment ')).length,8);
  assert.deepEqual(after,before);
});
