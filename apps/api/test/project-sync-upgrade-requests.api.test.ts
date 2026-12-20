import assert from 'node:assert/strict';
import {test} from 'node:test';
import {peerFixedSiteBases} from '@taskcup/shared';
import {OutboundClient} from '../src/core/outbound';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {ProjectSourceRegistry} from '../src/modules/peer-sync/providers/project-registry';
import {PeerSyncStore} from '../src/modules/peer-sync/sync-store';
import {DetailedSource,elapse,prepared,upgrade} from './fixtures/project-recovery';
import {detailFixture} from './fixtures/project-source-details';
import {passFixture} from './fixtures/project-sync-pass';
import {until,withWebhookEnv} from './fixtures/webhooks';
import {response} from './issues-fixture';

// 1.3.0 kept another form of an issue and no catalogue, so the first snapshot after it finds every issue changed. With the form unchanged
// the snapshot finds only what 1.3.0 left out.
const before={
  'and every issue takes its new form':"UPDATE peer_project_issue_versions SET remote_hash='1.3.0'; UPDATE peer_project_passes SET environment=NULL;",
  'of unchanged issues':'',
};
for (const provider of ['clickup','linear','asana'] as const) for (const [title,earlier] of Object.entries(before))
  test('an upgrade from 1.3.0 '+title+' reads each '+provider+' issue once',async t=>{
    withWebhookEnv(t);
    const [baseUrl,remoteProject,token]=await detailFixture(t,provider),credential={kind:'token' as const,token};
    const reads:string[]=[];
    const f=await passFixture(t,async fixture=>{
      const {rows:[site]}=await fixture.db.pool.query<{id:string}>('SELECT id FROM peer_sites WHERE provider=$1',[provider]);
      const id=site?.id??fixture.main.id,config=await fixture.app.get(PeerSyncStore).configuration(fixture.db.pool,id);
      const source=await fixture.app.get(ProjectSourceRegistry).connect({id,projectId:fixture.main.id,baseUrl,provider,version:1,available:true,
        oauthPeerId:null},config!,credential,new AbortController().signal);
      const details=source.details.bind(source),issues=source.issues.bind(source);
      source.details=(project,issue,kind,cursor,context)=>{
        reads.push([issue.id,kind,cursor].join(' '));
        return details(project,issue,kind,cursor,context);
      };
      source.issues=async(...args)=>{
        const page=await issues(...args);
        reads.push(...page.items.map(issue=>issue.id+' issue'));
        return page;
      };
      return source;
    },{provider,name:'Warehouse',remoteProject,credential,baseUrl:provider==='linear'?baseUrl:peerFixedSiteBases[provider]!});
    const requests:string[]=[],send=OutboundClient.prototype.request;
    t.mock.method(OutboundClient.prototype,'request',function(this:OutboundClient,...args:Parameters<typeof send>){
      requests.push(args[0]+' '+String(args[1]?.body??''));
      return send.apply(this,args);
    });
    await response(await f.request(f.admin,f.path+'/start','POST',{remoteProject,confirmUnrestricted:true,
      mapping:{types:{},statuses:{},priorities:{},people:{}}}),200);
    await f.idle();
    const ids=(await f.db.pool.query<{id:string}>('SELECT remote_id AS id FROM peer_sync_bindings')).rows.map(row=>row.id);
    const counted=()=>{
      const counts:Record<string,number>={};
      for (const request of requests.splice(0)) if (ids.some(id=>request.includes(id))) counts[request]=(counts[request]??0)+1;
      return counts;
    };
    const first=counted();
    await f.control('pause');
    await f.db.pool.query(await upgrade(false)+earlier);
    reads.length=0;
    await f.control('resume');
    await f.idle();
    await elapse(f,0.5,6);
    assert.equal((await f.db.pool.query('SELECT FROM peer_project_recovery_pages')).rowCount,0);
    assert.equal(reads.filter(read=>read.endsWith(' issue')).length,ids.length,'one snapshot');
    assert.ok(reads.some(read=>read.includes(' attachment')),'the files 1.3.0 passed over are read');
    assert.deepEqual(reads.filter((read,index)=>reads.indexOf(read)!==index),[],'nothing is read twice');
    const again=Object.entries(counted()).filter(([request,count])=>count>(first[request]??1));
    assert.deepEqual(again,[],'the upgrade asks about an issue no more often than the first transfer');
  });

test('missed details wait until a page of changes has its catalogue',async t=>{
  let refused=false;
  class CataloguedSource extends DetailedSource {
    async environment() {
      if (refused) throw new SourceFailure('retry',60_000);
      return {types:[{id:'t',name:'Task'}]};
    }
  }
  const source=new CataloguedSource(2,2),f=await prepared(t,source,{comments:1},'gitlab');
  await f.control('pause');
  await f.db.pool.query(await upgrade());
  await f.db.pool.query(`UPDATE peer_project_passes SET checkpoint=checkpoint||'{"details":"complete"}';
    INSERT INTO peer_project_recovery_pages(site_id,binding_id,kind) SELECT site_id,id,'comment' FROM peer_sync_bindings`);
  source.ready=true;
  source.changeItems=[{...source.issue(1),title:'Recounted',comments:0}];
  source.calls=[];
  refused=true;
  await f.control('resume');
  const state=async()=>(await f.db.pool.query<{unsettled:boolean;open:boolean}>(`SELECT checkpoint?'unsettled' AS unsettled,
    recovery_until IS NOT NULL AS open FROM peer_project_passes`)).rows[0]!;
  await until(async()=>(await f.passRow())?.last_problem==='retry'||undefined,'the refusal was not met');
  assert.deepEqual(await state(),{unsettled:true,open:false});
  assert.deepEqual(source.calls.filter(call=>call.operation==='comment:30002'),[]);
  refused=false;
  source.changeItems=[];
  await elapse(f,2,3);
  assert.deepEqual(await state(),{unsettled:false,open:false});
  assert.equal(source.calls.filter(call=>call.operation==='comment:30002').length,1);
  assert.equal((await f.db.pool.query('SELECT FROM peer_project_recovery_pages')).rowCount,0);
});
