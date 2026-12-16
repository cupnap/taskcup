import assert from 'node:assert/strict';
import {test} from 'node:test';
import {passFixture,PassSource,sourceIssue} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';
import {response} from './issues-fixture';
import type {ProjectSyncPreview} from '@taskcup/shared';

test('a mapped historical author keeps attribution when the assignee cannot access the new private project',async t=>{
  const source=new PassSource(1),writer={id:'planner',name:'Планировщик',active:true};
  source.issue=n=>({...sourceIssue(n),author:writer,assignee:writer});
  const f=await passFixture(t,source);
  const preview=await response<ProjectSyncPreview>(await f.request(f.admin,f.path+'/preview','POST',f.selection),200);
  assert.ok(preview.targets.people.some(p=>p.id===f.member.id));
  const types=Object.fromEntries(preview.options.types.map(x=>[x.id,x.suggested??preview.targets.types[0]!.id]));
  await response(await f.request(f.admin,f.path+'/start','POST',{...f.selection,mapping:{types,statuses:Object.fromEntries(preview.options.statuses.map(s=>[s.id,s.suggested??preview.targets.statuses[0]!.id])),priorities:{},people:{planner:f.member.id}}}),200);
  const pass=await f.phase('changes');
  const {rows:[row]}=await f.db.pool.query(`SELECT i.author_id,i.assignee_id,v.source_assignee->>'id' AS remote FROM peer_sync_bindings b
    JOIN issues i ON i.id=b.issue_id JOIN peer_project_issue_versions v ON v.binding_id=b.id WHERE b.site_id=$1`,[pass.site_id]);
  assert.deepEqual(row,{author_id:f.member.id,assignee_id:null,remote:writer.id});
  assert.ok((await f.status())?.problems.some(p=>p.reason==='unmapped'));
  const project=(await f.status())!.projectId;
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[project,f.member.id]);
  source.changeItems=[source.issue(1)];
  await f.wake();
  await until(async()=>(await f.db.pool.query('SELECT FROM issues WHERE project_id=$1 AND assignee_id=$2',[project,f.member.id])).rowCount||undefined,
    'the next read must apply the mapping once the local assignee is eligible',12000);
});
