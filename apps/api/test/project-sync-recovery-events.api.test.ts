import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {SourceIssue} from '../src/modules/peer-sync/project-source';
import {ProjectRelations} from '../src/modules/peer-sync/project-relations';
import {PassSource,passFixture,sourceIssue} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';

type Fixture=Awaited<ReturnType<typeof passFixture>>;
async function outbox(f:Fixture) {
  const marker=(await f.db.pool.query('SELECT coalesce(max(position),0) AS position FROM outbox_events')).rows[0].position;
  return async()=>(await f.db.pool.query('SELECT position,id,type,payload FROM outbox_events WHERE position>$1 ORDER BY position',[marker])).rows;
}

class RecoverySource extends PassSource {
  missing=false;
  reads=0;
  current:SourceIssue=sourceIssue(1);
  override async issues(...args:Parameters<PassSource['issues']>) {
    const page=await super.issues(...args);
    return this.missing?{...page,items:[]}:page;
  }
  async readIssue() {
    this.reads++;
    return this.current;
  }
}

test('outbox: stable-ID recovery of a changed record emits only a batch event',async t=>{
  const source=new RecoverySource(1);
  const f=await passFixture(t,source);
  const started=await f.start();
  await f.idle();
  const projectId=started.pass!.projectId;
  const events=await outbox(f);
  source.missing=true;
  source.current={...sourceIssue(1),title:'Версия, доступная только по стабильному ID',updated:'2026-03-08T11:24:00Z'};
  await f.db.pool.query('UPDATE peer_project_passes SET next_snapshot_at=now(),ready_at=now()');
  const row=await until(async()=>(await f.rows()).find(row=>row.title.includes('стабильному ID')),'changed missing ID did not recover',15000);
  await f.idle();
  const projectEvents=(await events()).filter(r=>r.payload.projectId===projectId || r.payload.issueId===row.id);
  t.diagnostic(JSON.stringify({issue:row.id,recoveredTitle:row.title,projectEvents}));
  assert.deepEqual(projectEvents.map(event=>event.type),['peer-sync.project.batch']);
});

test('every page write aggregates events from explicit and nested transactions',async t=>{
  const f=await passFixture(t,new PassSource(1));
  const relations=f.app.get(ProjectRelations);
  const materialize=relations.materialize.bind(relations);
  const events=await outbox(f);
  t.mock.method(relations,'materialize',async(...args:Parameters<typeof materialize>)=>{
    const [tx,,target]=args;
    const event={type:'peer-sync.site.changed' as const,payload:{projectId:f.main.id,siteId:target.siteId,operation:'updated' as const}};
    tx.publish(event);
    await f.db.transaction(nested=>{nested.publish(event);return Promise.resolve();});
    return materialize(...args);
  });
  await f.start();
  await f.idle();
  const site=(await f.passRow())!.site_id;
  const written=(await events()).filter(row=>row.payload.siteId===site);
  assert.deepEqual(written.map(row=>[row.type,row.payload.count]),[['peer-sync.project.batch',1]]);
});

test('stable-ID recovery stays quiet on replay and preserves the permission notification on restriction',async t=>{
  const source=new RecoverySource(1);
  const f=await passFixture(t,source);
  const projectId=(await f.start()).pass!.projectId;
  await f.idle();
  const issueId=(await f.rows())[0]!.id;
  source.missing=true;
  for (const restricted of [false,true]) {
    const events=await outbox(f);
    if (restricted) source.current={id:sourceIssue(1).id,key:'SHOP-1',availability:'restricted'};
    const before=source.reads;
    await f.db.pool.query('UPDATE peer_project_passes SET next_snapshot_at=now(),ready_at=now()');
    await until(async()=>source.reads>before||undefined,'stable ID was not read');
    await f.idle();
    const written=(await events()).filter(r=>r.payload.projectId===projectId || r.payload.issueId===issueId);
    assert.deepEqual(written.map(e=>e.type),restricted?['permissions.changed']:[]);
  }
});
