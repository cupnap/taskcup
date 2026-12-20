import assert from 'node:assert/strict';
import {test} from 'node:test';
import {SourceFailure,type SourceIssueIdentity,type SourceProject,type SourceRenderContext} from '../src/modules/peer-sync/project-source';
import {projectSourceKeys} from '../src/modules/peer-sync/providers/project-keys';
import {sourceIssue} from './fixtures/project-sync-pass';
import {connected,trackers,type Remote} from './fixtures/source-trackers';
import {twoWay,WritingSource} from './fixtures/source-writeback';
import {until,withWebhookEnv} from './fixtures/webhooks';

// Two issues show the descriptions a tracker returned: the first one a picture Taskcup could not read, the second one text it holds whole.
class TrackerText extends WritingSource {
  readonly copies:Awaited<ReturnType<typeof readCopy>>[]=[];
  override issue=(number:number)=>({...sourceIssue(number),...this.remote.get(sourceIssue(number).id),description:this.copies[number-1]!.description});
  override async readIssue(project:SourceProject,issue:SourceIssueIdentity,context?:SourceRenderContext) {
    const row=await super.readIssue(project,issue),{merge}=this.copies[Number(issue.key.split('-')[1])-1]!;
    return {...row,...context?.merging&&{merge}};
  }
}

async function readCopy(source:Awaited<ReturnType<typeof connected>>,remote:Remote,text:string) {
  remote.store(text);
  const issue=await source.readIssue!(remote.project,remote.issue,{projectKey:remote.project.key,merging:true});
  assert.ok(issue.availability==='available' && issue.merge,'the merge receives the text the tracker stores');
  assert.equal(issue.merge.source.text,text);
  const plain=await source.readIssue!(remote.project,remote.issue,{projectKey:remote.project.key});
  assert.ok(plain.availability==='available' && !('merge' in plain),'a transfer compares the issue without it');
  return issue;
}

test('every tracker that takes Taskcup edits through its own connection is covered here',()=>{
  assert.deepEqual(Object.keys(trackers).sort(),projectSourceKeys.filter(provider=>!provider.startsWith('jira')).sort());
});

for (const [provider,{setup,picture:lost,kept}] of Object.entries(trackers)) {
  test(provider+' keeps a picture Taskcup could not transfer when the text is edited in Taskcup',async t=>{
    withWebhookEnv(t);
    const remote=await setup(t),source=new TrackerText(2);
    const f=await twoWay(t,2,source,async app=>{
      const origin=await connected(app,provider,remote);
      for (const text of [lost??kept,kept]) source.copies.push(await readCopy(origin,remote,text));
    });
    await f.describe('Recount the stock',1,{title:'Recount on Friday'});
    await f.describe('Recount the stock',2);
    await until(async()=>source.patches.some(patch=>patch.id==='30002') && source.patches.some(patch=>patch.id==='30001') || undefined,'the edits were not sent',20_000);
    await f.idle();
    const sent=(id:string)=>source.patches.filter(patch=>patch.id===id).flatMap(({title,description})=>[...title?['title']:[],...description?['description']:[]]);
    assert.deepEqual(sent('30002'),['description'],'text Taskcup holds whole is written');
    assert.deepEqual(sent('30001'),lost?['title']:['title','description'],'the other fields still reach the source');
    const {rows}=await f.db.pool.query<{id:string;codes:string[]}>("SELECT remote_id AS id,warning_codes AS codes FROM peer_project_reports WHERE reason='writeback-failed'");
    assert.deepEqual(rows,lost?[{id:'30001',codes:['description:unmapped-file']}]:[]);
  });
}

test('an outage of the source is not mistaken for lost content',async t=>{
  const f=await twoWay(t);
  f.source.failWrite=()=>new SourceFailure('retry',1000);
  await f.describe('Recount the stock');
  await until(async()=>f.source.writes>0 || undefined,'the edit was not sent',20_000);
  assert.equal(await f.reported(),false);
});
