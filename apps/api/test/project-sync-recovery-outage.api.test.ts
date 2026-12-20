import assert from 'node:assert/strict';
import {test} from 'node:test';
import {SourceFailure,type SourceCheckpoint,type SourceProject} from '../src/modules/peer-sync/project-source';
import {DetailedSource,bodies,elapse,prepared,recover} from './fixtures/project-recovery';

class FailingSource extends DetailedSource {
  down:'nothing'|'details'|'everything'='nothing';
  private answer() {if (this.down==='everything') throw this.fail();}
  override async issues(project:SourceProject,cursor:SourceCheckpoint) {this.answer();return super.issues(project,cursor);}
  override async changes(project:SourceProject,cursor:SourceCheckpoint) {this.answer();return super.changes(project,cursor);}
  override async details(...args:Parameters<DetailedSource['details']>) {
    if (this.down!=='nothing') throw this.fail();
    return super.details(...args);
  }
}

const failures={
  'errors 500':()=>new SourceFailure('retry'),
  'Retry-After of a minute':()=>new SourceFailure('retry',60_000),
  'Retry-After of an hour':()=>new SourceFailure('retry',3_600_000),
  'a revoked token':()=>new SourceFailure('authorization'),
};

const issues=20,hour=120;
for (const down of ['details','everything'] as const) for (const [name,fail] of Object.entries(failures))
  test('an hour of '+name+' on '+down+' delays recovery and loses nothing',async t=>{
    const source=new FailingSource(issues,issues);
    const f=await prepared(t,source,{comments:1});
    source.fail=fail;
    // The source goes down inside an open turn, right after it served the list of changes.
    const details=source.details.bind(source);
    source.details=async(...args)=>{
      source.down=down;
      source.details=details;
      return details(...args);
    };
    await recover(f);
    // Every half a minute something may happen, as on the wall clock.
    await elapse(f,0.5,hour);
    assert.equal((await bodies(f)).length,0);

    source.down='nothing';
    if (name==='a revoked token') {
      const {rows:[config]}=await f.db.pool.query('SELECT version FROM peer_sync_configurations WHERE site_id=$1',[f.site.id]);
      const saved=await f.request(f.admin,f.path.replace('/project-sync','/sync'),'PUT',{version:config.version,enabled:false,actorId:null,
        syncComments:true,syncAttachments:true,syncWorklogs:true,statuses:[],credential:{kind:'token',token:'replacement'}});
      assert.ok(saved.ok,saved.status+' '+await saved.text());
      if ((await f.passRow())?.state!=='running') await f.control('resume');
      await elapse(f,0.5,4);
    } else await elapse(f,0.5,hour);
    assert.equal((await bodies(f)).length,issues);
    assert.equal((await f.db.pool.query('SELECT FROM peer_project_recovery_pages')).rowCount,0);
    assert.deepEqual((await f.status())?.problems.filter(p=>['retry','authorization'].includes(p.reason)),[]);
  });

test('the first page that answers after an outage releases the others at once',async t=>{
  const source=new FailingSource(6,6);
  const f=await prepared(t,source,{comments:1});
  source.down='details';
  await recover(f);
  await elapse(f,0.5,6);
  source.down='nothing';
  await f.db.pool.query(`UPDATE peer_project_recovery_pages SET retry_at=CASE WHEN binding_id=(SELECT min(binding_id::text)::uuid
    FROM peer_project_recovery_pages) THEN now() ELSE now()+interval '4 hours' END`);
  await elapse(f,0.5);
  assert.equal((await bodies(f)).length,6);
});
