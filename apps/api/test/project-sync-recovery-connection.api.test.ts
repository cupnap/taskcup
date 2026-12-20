import assert from 'node:assert/strict';
import {test} from 'node:test';
import {OutboundClient} from '../src/core/outbound';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {sourceOutbound,withinRecoveryBudget} from '../src/modules/peer-sync/project-recovery-budget';
import {gate} from './fixtures/peer-sync-sites';
import {DetailedSource,bodies,prepared,recover} from './fixtures/project-recovery';
import {until} from './fixtures/webhooks';

type F=Awaited<ReturnType<typeof prepared>>;
async function saveToken(f:F,token:string) {
  const {rows:[config]}=await f.db.pool.query('SELECT version FROM peer_sync_configurations WHERE site_id=$1',[f.site.id]);
  const saved=await f.request(f.admin,f.path.replace('/project-sync','/sync'),'PUT',{version:config.version,enabled:false,actorId:null,
    syncComments:true,syncAttachments:true,syncWorklogs:true,statuses:[],credential:{kind:'token',token}});
  assert.ok(saved.ok,saved.status+' '+await saved.text());
}

for (const [title,token,charged] of [['of the replaced token leaves the budget of the new one alone','replacement',false],
  ['of a token saved again still slows recovery down','fixture-token',true]] as const) test('a late refusal '+title,async t=>{
  const f=await prepared(t,new DetailedSource(1),{});
  await f.control('pause');
  await saveToken(f,'fixture-token');
  const sent=gate(),release=gate();
  let requests=0;
  t.mock.method(OutboundClient.prototype,'request',async()=>{
    if (++requests>1) return {status:200,headers:{},body:Buffer.from('{}')};
    sent.resolve();
    await release.promise;
    return {status:429,headers:{'retry-after':'3600','x-ratelimit-limit':'1'},body:Buffer.from('{}')};
  });
  const outbound=sourceOutbound(f.db.pool);
  const page=()=>withinRecoveryBudget(f.db,{source:f.site.id,provider:'github'},async()=>{await outbound.request('https://warehouse.example/comments');});
  const old=page();
  await sent.promise;
  await saveToken(f,token);
  assert.equal(await page(),true);
  release.resolve();
  await old;
  const {rows:[budget]}=await f.db.pool.query(`SELECT pace,extract(epoch FROM next_at-clock_timestamp())::float8 AS wait
    FROM peer_project_recovery_limits WHERE source_site_id=$1`,[f.site.id]);
  assert.equal(budget.pace,charged?2:1);
  assert.equal(budget.wait>30,charged);
});

test('a connection created anew does not wait out the limits of the removed one',async t=>{
  const source=new DetailedSource(3,3);
  const f=await prepared(t,source,{comments:1});
  const details=source.details.bind(source);
  let limited=true;
  source.details=async(...args)=>{if (limited) throw new SourceFailure('retry',3_600_000);return details(...args);};
  await recover(f);
  const limit=await until(async()=>(await f.status())?.sourceRetryAt,'the source was not limited');
  await f.db.pool.query("UPDATE peer_project_recovery_limits SET next_at=now()+interval '1 hour',pace=32");
  const sites='/projects/'+f.main.id+'/peer-sites';
  const {rows:[old]}=await f.db.pool.query('SELECT provider,base_url,version FROM peer_sites WHERE id=$1',[f.site.id]);
  assert.equal((await f.request(f.admin,sites+'/'+f.site.id+'?version='+old.version,'DELETE')).status,204);
  assert.ok(Date.parse((limit as string))>Date.now()+3_000_000,'the removed connection still had to wait');
  const added=await f.request(f.admin,sites,'POST',{name:'Replacement',provider:old.provider,baseUrl:old.base_url});
  assert.ok(added.ok);
  const {id}=await added.json();
  assert.ok((await f.request(f.admin,sites+'/'+id+'/sync','PUT',{version:0,enabled:false,actorId:null,syncComments:true,
    syncAttachments:true,syncWorklogs:true,statuses:[],credential:{kind:'token',token:'replacement'}})).ok);
  limited=false;
  const started=await f.request(f.admin,sites+'/'+id+'/project-sync/start','POST',{...f.selection,confirmUnrestricted:true,
    mapping:{types:{},statuses:{},priorities:{},people:{}}});
  assert.ok(started.ok,started.status+' '+await started.text());
  await until(async()=>(await bodies(f)).length===3||undefined,'the new connection waits for the old one',10_000);
});
