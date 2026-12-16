import assert from 'node:assert/strict';
import {test} from 'node:test';
import {jiraIssue,verifyJira} from './fixtures/jira-verify';
import {until} from './fixtures/webhooks';

test('Jira HTTP: a changed issue missing from a snapshot emits only a batch event when recovered by ID',async t=>{
  const remote=jiraIssue();
  let omit=false,omitted=0;
  const f=await verifyJira(t,{issues:[remote],delta:[],intercept:req=>{
    if(omit && req.path==='search/jql' && req.url.searchParams.get('fields')?.includes('summary') &&
      !req.url.searchParams.get('jql')?.includes('updated <=')) {
      omitted++;
      return {status:200,value:{issues:[],isLast:true}};
    }
  }});
  const started=await f.importProject();
  const pass=await f.idle();
  const projectId=started.pass!.projectId;
  const row=async()=>(await f.db.pool.query('SELECT id,title FROM issues WHERE project_id=$1',[projectId])).rows[0];
  const before=await row();
  const prior=(await f.db.pool.query('SELECT max(position) FROM outbox_events')).rows[0].max;
  const priorCalls=f.calls.length;
  omit=true;
  remote.fields.summary='Новая версия, пропущенная поиском';
  remote.fields.updated=new Date().toISOString();
  await f.db.pool.query('UPDATE peer_project_passes SET next_snapshot_at=now(),ready_at=now() WHERE site_id=$1',[pass.site_id]);
  const after=await until(async()=>{
    const current=await row();
    return current?.title===remote.fields.summary?current:undefined;
  },'stable-ID read did not recover current title',15000);
  await f.idle();
  const events=(await f.db.pool.query(`SELECT position,type,payload FROM outbox_events WHERE position>$1
    AND (payload->>'issueId'=$2 OR payload->>'projectId'=$3) ORDER BY position`,[prior,before.id,projectId])).rows;
  const directReads=f.calls.slice(priorCalls).filter(req=>req.path==='issue/'+remote.id ||
    req.path==='issue/bulkfetch' && req.input.issueIdsOrKeys?.includes(remote.id)).map(req=>req.path);
  t.diagnostic(JSON.stringify({omitted,directReads,before,after,events}));
  assert.ok(omitted>0 && directReads.length>0);
  assert.equal(after.id,before.id);
  assert.deepEqual(events.map(event=>event.type),['peer-sync.project.batch']);
});
