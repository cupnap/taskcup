import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
import type {Issue} from '@taskcup/shared';
import {migrate} from '../src/migrate';
import {issue,pair,wake,type Instance} from './fixtures/peer-sync-sites';
import {until,withWebhookEnv} from './fixtures/webhooks';
import {issueFixture,response} from './issues-fixture';

const cutover='4085_peer_sync_legacy_exports.sql';
const origins='4096_peer_sync_revision_origins.sql';

async function upgrade(f:Instance) {
  await f.db.pool.query('ALTER TABLE peer_sync_bindings DROP COLUMN IF EXISTS legacy_field_baseline');
  await f.db.pool.query('DELETE FROM taskcup_migrations WHERE name=$1',[cutover]);
  await f.db.pool.query('UPDATE taskcup_migrations SET applied_at=clock_timestamp() WHERE name=$1',[origins]);
  await migrate(f.db.pool, undefined, {maintenance: true});
}

for (const first of ['sender','recipient','ack-sender','ack-recipient','independent','owner-revert','credential-revert','expired-audit'] as const) {
  test('an unfinished pre-origin Taskcup export survives upgrading both instances: '+first,async t=>{
    withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'127.0.0.1'});
    const cluster=process.env.DATABASE_URL;
    const a=await issueFixture(t);
    process.env.DATABASE_URL=cluster;
    const b=await issueFixture(t);
    const original='Ожидаем накладную',sent='Накладная в пути',latest='Накладная доставлена на склад';
    const ia=await issue(a,original),ib=await issue(b,original);
    const fromA=await pair(a,b,ia,ib,'taskcup',{syncComments:false});
    const fromB=await pair(b,a,ib,ia,'remote',{syncComments:false});
    for (const f of [a,b]) {
      await f.db.pool.query("UPDATE peer_sites SET sync_backoff_until=now()+interval '1 hour'");
      await wake(f);
    }
    const patch=async (f:Instance,target:Issue,actor:typeof f.admin,title:string)=>
      response<Issue>(await f.request(actor,'/issues/'+target.key,'PATCH',{title}),200);
    await patch(a,ia,a.member,sent);
    // The old worker committed this checkpoint before issuing PATCH /issues/:key.
    await a.db.pool.query("UPDATE peer_sync_bindings SET baseline=baseline #- '{local,title}' WHERE id=$1",[fromA.binding.id]);
    await patch(a,ia,a.member,latest);
    // Legacy writes went through the ordinary issue endpoint with the peer credential.
    const oldWrite=async (title:string)=>response(await fetch(b.base+'/issues/'+ib.key,{method:'PATCH',headers:{
      authorization:'Bearer '+fromA.remoteToken,'x-taskcup-request':'1','content-type':'application/json',
    },body:JSON.stringify({title})}),200);
    await oldWrite(sent);
    if (first.startsWith('ack-')) {
      // The old release acknowledged this exact pair of values even if a newer
      // source edit had arrived while the recipient was applying the first.
      const hash=createHash('sha256').update(JSON.stringify(sent)).digest('hex');
      const {rows:[remote]}=await b.db.pool.query<{updated_at:Date}>('SELECT updated_at FROM issues WHERE id=$1',[ib.id]);
      await a.db.pool.query(`UPDATE peer_sync_bindings SET last_synced_at=clock_timestamp(),remote_observed_at=$2,
        baseline=jsonb_set(jsonb_set(baseline,'{local,title}',to_jsonb($3::text)),'{remote,title}',to_jsonb($3::text))
        WHERE id=$1`,[fromA.binding.id,remote!.updated_at,hash]);
    }
    const independent='Накладная переоформлена получателем';
    if (first==='independent') await patch(b,ib,b.member,independent);
    if (first==='owner-revert') {
      await patch(b,ib,b.admin,independent);
      await patch(b,ib,b.admin,sent);
    }
    if (first==='credential-revert') {
      await oldWrite(independent);
      await oldWrite(sent);
    }
    if (first==='expired-audit') await b.db.pool.query("DELETE FROM audit_entries WHERE object_id=$1 AND route='/issues/:issueKey'",[ib.id]);
    const ambiguous=first==='owner-revert'||first==='credential-revert'||first==='expired-audit';
    const expected=first==='owner-revert'?sent:first==='independent'?independent:latest;
    for (const f of [a,b]) await upgrade(f);
    const resume=async (f:Instance)=>{
      await f.db.pool.query("UPDATE peer_sites SET sync_backoff_until=NULL,sync_poll_at=now()+interval '1 hour'");
      await wake(f);
    };
    const starter=first.endsWith('sender')?a:b;
    const {rows:[clock]}=await starter.db.pool.query<{at:string}>('SELECT sync_dispatched_at::text AS at FROM peer_sites');
    await resume(starter);
    await until(async()=>!!(await starter.db.pool.query(
      'SELECT FROM peer_sites WHERE sync_dispatched_at>$1 AND sync_lease_id IS NULL',[clock!.at])).rowCount||undefined,
    'first direction did not finish its reconciliation attempt',20_000);
    await resume(starter===a?b:a);
    if (ambiguous) {
      await until(async()=> (await fromA.read()).state==='field-conflict'||undefined,'the sender must surface the ambiguous legacy edit',20_000);
      for (const [f,item,value] of [[a,ia,latest],[b,ib,sent]] as const)
        assert.equal((await response<Issue>(await f.request(f.member,'/issues/'+item.key),200)).title,value);
      if (expected===sent) await patch(a,ia,a.member,expected);
      else await patch(b,ib,b.member,expected);
      await wake(a);
      await wake(b);
    }
    await until(async()=>{
      const [left,right]=await Promise.all([fromA.read(),fromB.read()]);
      const readTitle=(f:Instance,i:Issue)=>f.request(f.member,'/issues/'+i.key).then(r=>response<Issue>(r,200)).then(r=>r.title);
      const titles=await Promise.all([readTitle(a,ia),readTitle(b,ib)]);
      return [left,right].every(link=>link.state==='synced') && titles.every(title=>title===expected)||undefined;
    },'both upgraded Taskcups must keep the latest edit: '+expected,20_000);
    const history=await a.db.pool.query<{new_value:string}>(
      "SELECT new_value FROM issue_history WHERE issue_id=$1 AND field='title' ORDER BY created_at,id",[ia.id]);
    assert.deepEqual(history.rows.map(row=>row.new_value),expected===latest?[sent,latest]:[sent,latest,expected]);
  });
}

test('a settled pre-origin pair accepts a new independent edit after both Taskcups upgrade',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'127.0.0.1'});
  const cluster=process.env.DATABASE_URL;
  const a=await issueFixture(t);
  process.env.DATABASE_URL=cluster;
  const b=await issueFixture(t);
  const title='Проверена опись';
  const ia=await issue(a,title),ib=await issue(b,title);
  const fromA=await pair(a,b,ia,ib,'taskcup',{syncComments:false});
  const fromB=await pair(b,a,ib,ia,'remote',{syncComments:false});
  for (const f of [a,b]) {
    await f.db.pool.query("UPDATE peer_sites SET sync_backoff_until=now()+interval '1 hour'");
    await wake(f);
    await upgrade(f);
  }
  const edited='Проверена опись и подпись кладовщика';
  await response(await b.request(b.member,'/issues/'+ib.key,'PATCH',{title:edited}),200);
  for (const f of [a,b]) {
    await f.db.pool.query('UPDATE peer_sites SET sync_backoff_until=NULL');
    await wake(f);
  }
  await until(async()=>{
    const [left,right]=await Promise.all([fromA.read(),fromB.read()]);
    const actual=await response<Issue>(await a.request(a.member,'/issues/'+ia.key),200);
    return left.state==='synced' && right.state==='synced' && actual.title===edited||undefined;
  },'the independent edit on a settled pair must converge without manual intervention',20_000);
});
