import assert from 'node:assert/strict';
import {test} from 'node:test';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {github,WritingSource} from './fixtures/source-writeback';
import {passFixture} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';
import {upgrade} from './fixtures/project-recovery';

test('only replacing the limited token lifts the source pause',async t=>{
  const source=new WritingSource(1);
  const base=source.issue;
  source.issue=n=>({...base(n),comments:1});
  const f=await passFixture(t,source,github);
  await f.start();
  await f.idle();
  await f.control('pause');
  await f.db.pool.query(await upgrade());
  source.before=async operation=>{if (operation==='comment') throw new SourceFailure('retry',3_600_000);};
  await f.control('resume');
  await until(async()=>(await f.db.pool.query('SELECT FROM peer_project_source_cooldowns')).rowCount||undefined,'no cooldown');
  source.before=async()=>{};
  source.calls=[];
  await f.control('pause');
  const status=await f.control('resume');
  await new Promise(resolve=>setTimeout(resolve,500));
  assert.equal(source.calls.length,0);
  const {rows:[config]}=await f.db.pool.query('SELECT version FROM peer_sync_configurations WHERE site_id=$1',[f.site.id]);
  const saved=await f.request(f.admin,f.path.replace('/project-sync','/sync'),'PUT',{version:config.version,enabled:false,actorId:null,
    syncComments:true,syncAttachments:true,syncWorklogs:true,statuses:[],credential:{kind:'token',token:'replacement'}});
  assert.ok(saved.ok,saved.status+' '+await saved.text());
  await f.control('pause');
  await f.control('resume');
  await until(async()=>source.calls.length||undefined,'new token waits for the old limit',6000);
  assert.ok(Date.parse(status.pass?.sourceRetryAt??'')>Date.now()+3_500_000);
  assert.equal((await f.status())?.sourceRetryAt,undefined);
});
