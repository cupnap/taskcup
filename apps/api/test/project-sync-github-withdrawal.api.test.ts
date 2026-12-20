import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue,Page,WebhookDelivery,WebhookDeliveryDetail} from '@taskcup/shared';
import {project} from './fixtures/project-source-github';
import {later,next,projectValues,reported} from './fixtures/project-sync-github';
import {publicTransfer} from './fixtures/project-sync-github-public';
import {until,webhookReceiver} from './fixtures/webhooks';
import {response} from './issues-fixture';

// https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/managing-issue-fields#setting-field-visibility:
// a field that gets restricted leaves the public projects that showed it.
test('a field that left the list of a public project is withdrawn everywhere, although no issue changed',async t=>{
  const {result,state,exposed,found}=await publicTransfer(t);
  assert.deepEqual(await exposed(/Roadmap: Note/u),['catalogue','suggestions']);
  assert.deepEqual(await exposed(/Seal checked/u),['issues','export']);
  assert.deepEqual(await found(),[project.key+'-1',project.key+'-2']);
  const board=state.boards[0]!,{fields}=board,items=structuredClone(state.items);
  board.fields=fields.filter(field=>field.id!=='PVTF_note');
  for (const item of Object.values(state.items).flat()) item.values=item.values.filter(row=>(row.field as {id:string}).id!=='PVTF_note');
  await next(result);
  await later(result);
  await next(result);
  assert.deepEqual(await exposed(/Roadmap: Note|Seal checked|Remote receipt/u),[]);
  assert.deepEqual(await found(),[]);
  assert.deepEqual(await reported(result,'unlisted-field','kept-locally'),[['unlisted-field','source','field:PVTF_note',[]]]);
  board.fields=fields;
  state.items=items;
  await next(result);
  assert.deepEqual(await exposed(/Roadmap: Note/u),['catalogue','suggestions'],'the field came back');
  assert.deepEqual((await projectValues(result)).find(([name])=>name==='Note'),['Note','Seal checked']);
  assert.deepEqual(await reported(result,'unlisted-field','kept-locally'),[]);
});

test('a project that became private takes back what it showed and leaves what was written in Taskcup',async t=>{
  const {result,state,row,exposed,value,edit}=await publicTransfer(t),{f,projectId}=result;
  await edit(1,'Edited in Taskcup');
  await edit(1,'Remote receipt');
  await edit(1,'Signed by the shift');
  assert.deepEqual(await exposed(/Remote receipt/u),['history']);
  assert.deepEqual(await exposed(/Rollout window|Audit window/u),['issues','export','sprints']);
  state.boards[0]!.public=false;
  await next(result);
  assert.deepEqual(await exposed(/Remote receipt|Seal checked|Roadmap: (?!Note)|Rollout window|Audit window/u),[]);
  assert.deepEqual([await value(1),await value(2)],['Signed by the shift',undefined]);
  assert.deepEqual(await exposed(/Edited in Taskcup/u),['history'],'the edits made in Taskcup keep their history');
  assert.deepEqual(await reported(result,'kept-locally'),[['kept-locally','source','field:PVTF_note',['Roadmap: Note']]]);
  assert.deepEqual(await row('SELECT count(*)::int AS left FROM board_sprints WHERE deleted_at IS NULL AND project_id=$1',projectId),{left:0});
  state.boards[0]!.public=true;
  await next(result);
  assert.deepEqual([await value(1),await value(2)],['Signed by the shift','Seal checked'],'an edit made in Taskcup outlives the closed time');
  assert.deepEqual(await row('SELECT count(*)::int AS left FROM board_sprints WHERE deleted_at IS NULL AND project_id=$1',projectId),{left:2});
  assert.deepEqual((await f.db.pool.query("SELECT FROM peer_project_reports r JOIN peer_sites s ON s.id=r.site_id WHERE s.project_id=$1 AND r.reason='kept-locally'",[projectId])).rowCount,0);
});

test('a sprint of a closed project stays only where Taskcup uses it, and the report names it',async t=>{
  const {result,state,row,exposed}=await publicTransfer(t),{f,projectId}=result;
  const local=await response<Issue>(await f.request(f.admin,'/projects/'+projectId+'/issues','POST',{title:'Book the dock'}),201);
  const active=await row<{id:string}>("SELECT id FROM board_sprints WHERE project_id=$1 AND status='active'",projectId);
  await f.db.pool.query('UPDATE issues SET board_sprint_id=$2 WHERE id=$1',[local.id,active.id]);
  state.boards[0]!.public=false;
  await next(result);
  assert.deepEqual(await exposed(/Audit window/u),[]);
  assert.deepEqual((await f.db.pool.query('SELECT s.name,array(SELECT i.id FROM issues i WHERE i.board_sprint_id=s.id) AS members FROM board_sprints s WHERE s.deleted_at IS NULL AND s.project_id=$1',[projectId])).rows,
    [{name:'Rollout window',members:[local.id]}]);
  assert.deepEqual(await reported(result,'kept-locally'),[['kept-locally','source','sprint:PVTIF_sprint:a1b2c3d4',['Rollout window']]]);
});

test('the event journal stops showing values of a closed project that were delivered before',async t=>{
  const {result,state,edit}=await publicTransfer(t),{f,projectId}=result;
  const receiver=await webhookReceiver(t,({reply})=>{reply.writeHead(204).end();});
  const base='/projects/'+projectId+'/webhooks';
  const {item}=await response<{item:{id:string}}>(await f.request(f.admin,base,'POST',{name:'Dock board',url:receiver.url,events:['issue.updated']}),201);
  const journal=async()=>{
    const page=await response<Page<WebhookDelivery>>(await f.request(f.admin,base+'/'+item.id+'/deliveries'),200);
    return Promise.all(page.items.map(async row=>response<WebhookDeliveryDetail>(await f.request(f.admin,base+'/'+item.id+'/deliveries/'+row.id),200)));
  };
  const delivered=async(count:number)=>until(async()=>{
    const entries=await journal();
    return entries.length===count && entries.every(entry=>entry.delivery.finishedAt)?JSON.stringify(entries):undefined;
  },'The event was not delivered');
  await edit(1,'Edited in Taskcup');
  assert.match(await delivered(1),/Remote receipt[^]*Edited in Taskcup/u);
  state.boards[0]!.public=false;
  await next(result);
  assert.doesNotMatch(await delivered(1),/Remote receipt/u);
  await edit(1,'Signed by the shift');
  const after=await delivered(2);
  assert.match(after,/Edited in Taskcup[^]*Signed by the shift/u,'later events carry the edits made in Taskcup');
  assert.doesNotMatch(after,/Remote receipt/u);
  assert.doesNotMatch(JSON.stringify(receiver.requests.at(-1)!.body),/Remote receipt/u);
});
