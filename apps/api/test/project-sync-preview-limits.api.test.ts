import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import type {ProjectSyncMapping,ProjectSyncPreview} from '@taskcup/shared';
import {asanaProjectFixture,mira as asanaMira,oleg,project as asanaProject} from './fixtures/project-source-asana';
import {bulkTask,clickUpFixture,mira,remoteProject,task,token as clickUpToken} from './fixtures/project-source-clickup';
import {linearFixture,team,token as linearToken} from './fixtures/project-source-linear';
import {until,withWebhookEnv} from './fixtures/webhooks';
import {issueFixture,response} from './issues-fixture';

// https://developer.clickup.com/docs/rate-limits allows 100 requests a minute on most plans, https://developers.asana.com/docs/rate-limits
// 150 on free ones and https://linear.app/developers/rate-limiting 2500 an hour. The transfer begins with a preview, and its start
// reads the project once more in the same minute.
const minute=100;

type Assignee={name:string;email:string};
// `few` requests do not reach the last of 150 tasks.
type Remote={baseUrl:string;token:string;remoteProject:string;own:number;few:number;limit:(requests:number|undefined)=>void;left:()=>number|undefined;
  fill:(tasks:number,last?:Assignee)=>void};
const trackers:Record<string,(t:TestContext)=>Promise<Remote>>={
  async clickup(t) {
    const {state,origin}=await clickUpFixture(t);
    return {baseUrl:origin,token:clickUpToken,remoteProject,own:4,few:13,limit:requests=>{state.budget=requests;},left:()=>state.budget,
      fill:(tasks,last)=>{
        state.bulk=Array.from({length:tasks},(_,index)=>bulkTask(index,index%2===0));
        if (last) state.added=[task('86z000001',5_000_000,{name:'Late task',assignees:[{...mira,username:last.name,email:last.email}]})];
      }};
  },
  async asana(t) {
    const {state,base}=await asanaProjectFixture(t),[parent]=state.tasks;
    return {baseUrl:base,token:'fixture-token',remoteProject:asanaProject.gid,own:4,few:20,limit:requests=>{state.budget=requests;},left:()=>state.budget,
      fill:(tasks,last)=>{
        const rows=Array.from({length:tasks},(_,index)=>({...parent,gid:String(1300000000000000+index),name:'Pallet '+index,num_subtasks:index%2,created_by:oleg,
          assignee:last && index===tasks-1?{...asanaMira,gid:'1200000000000099',...last}:null}));
        state.tasks=[...state.tasks,...rows];
      }};
  },
  async linear(t) {
    const {state}=await linearFixture(t);
    return {baseUrl:'https://linear.app/acme',token:linearToken,remoteProject:team.id,own:4,few:7,limit:requests=>{state.budget=requests;},left:()=>state.budget,
      fill:(tasks,last)=>{
        for (let index=0;index<tasks;index++)
          state.nodes.set('bulk-'+index,{...state.nodes.get('issue-1')!,id:'bulk-'+index,identifier:'DOCK-'+(100+index),relations:[],
            ...last&&{comments:[],attachments:[],assignee:index===tasks-1?{id:'user-late',active:true,...last}:undefined}});
      }};
  },
};

async function previewed(t:TestContext,provider:string,remote:Remote) {
  withWebhookEnv(t);
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const sites='/projects/'+f.main.id+'/peer-sites',fixed=provider!=='linear';
  const site=await response<{id:string}>(await f.request(f.admin,sites,'POST',{provider,name:'Acme',...!fixed&&{baseUrl:remote.baseUrl}}),201);
  if (fixed) await f.db.pool.query('UPDATE peer_sites SET base_url=$2 WHERE id=$1',[site.id,remote.baseUrl]);
  const path=sites+'/'+site.id,selection={remoteProject:remote.remoteProject};
  await response(await f.request(f.admin,path+'/sync','PUT',{version:0,enabled:false,actorId:null,syncComments:true,syncAttachments:true,
    syncWorklogs:provider!=='linear',statuses:[],credential:{kind:'token',token:remote.token}}),200);
  const preview=()=>f.request(f.admin,path+'/project-sync/preview','POST',selection);
  const start=(shown:ProjectSyncPreview)=>{
    const mapping:ProjectSyncMapping={types:{},statuses:{},people:{},priorities:Object.fromEntries(shown.options.priorities
      .map(option=>[option.id,option.suggested??shown.targets.priorities[0]!.id]))};
    return f.request(f.admin,path+'/project-sync/start','POST',{...selection,confirmUnrestricted:true,mapping});
  };
  return {f,site,preview,start};
}

for (const [provider,open] of Object.entries(trackers)) {
  for (const tasks of [0,20,60,1000]) test(`${provider}: a project of ${tasks} more tasks is previewed and started within ${minute} requests a minute`,async t=>{
    const remote=await open(t),{preview,start}=await previewed(t,provider,remote);
    remote.fill(tasks);
    remote.limit(minute);
    const shown=await response<ProjectSyncPreview>(await preview(),200);
    const spent=minute-remote.left()!;
    const total=remote.own+tasks;
    if (shown.partial==='issues') assert.ok(shown.counts.issues>0 && shown.counts.issues<total,JSON.stringify(shown.counts));
    else assert.equal(shown.counts.issues,total);
    assert.equal(shown.problems.some(({reason})=>reason==='preview-limit'),shown.partial!==undefined);
    if (tasks===0) assert.equal(shown.partial,undefined,'a small project is shown whole');
    if (tasks===1000) assert.ok(shown.partial,'what was not read is told');
    assert.ok(shown.options.statuses.length);
    if (!shown.partial) assert.ok(shown.counts.attachments>0);
    await response(await start(shown),200);
    t.diagnostic(`${spent} requests, ${JSON.stringify({partial:shown.partial,...shown.counts})}`);
  });

  test(provider+': without a limit in the way the preview of a small project counts everything',async t=>{
    const remote=await open(t),{preview}=await previewed(t,provider,remote);
    remote.fill(5);
    const shown=await response<ProjectSyncPreview>(await preview(),200);
    assert.equal(shown.partial,undefined);
    assert.equal(shown.counts.issues,remote.own+5);
  });

  test(provider+': a preview refused before it read anything fails, and one refused later shows what it has',async t=>{
    const remote=await open(t),{preview}=await previewed(t,provider,remote);
    remote.fill(150);
    const seen=new Set<string>();
    for (let requests=0;requests<40;requests+=3) {
      remote.limit(requests);
      const reply=await preview();
      if (reply.status===503) {
        assert.ok(!seen.has('shown'),'more requests never show less');
        seen.add('refused');
        continue;
      }
      const shown=await response<ProjectSyncPreview>(reply,200);
      assert.ok(shown.partial && shown.options.statuses.length,'the statuses come first');
      seen.add('shown');
    }
    assert.deepEqual([...seen],['refused','shown']);
  });
}

test('clickup: a preview of a space with more lists or tasks than its share says that the list of issues is cut',async t=>{
  const {state,origin}=await clickUpFixture(t);
  const {preview}=await previewed(t,'clickup',{baseUrl:origin,token:clickUpToken,remoteProject} as Remote);
  state.archivedLists=Array.from({length:200},(_,index)=>({id:String(2000+index),name:'Season '+index}));
  state.budget=minute;
  const archive=await response<ProjectSyncPreview>(await preview(),200);
  assert.deepEqual([archive.partial,archive.counts.issues],['issues',4]);
  state.archivedLists=[];
  state.bulk=Array.from({length:6000},(_,index)=>bulkTask(index,false));
  state.budget=minute;
  const tasks=await response<ProjectSyncPreview>(await preview(),200);
  assert.equal(tasks.partial,'issues');
  assert.ok(tasks.counts.issues>=2000,'most requests go to the list: '+tasks.counts.issues);
});

const lateName='Late Person';
// The people of the Taskcup project who can be found by their address.
const matched=(shown:ProjectSyncPreview)=>shown.options.people.filter(person=>person.name===lateName).map(person=>person.suggested);

for (const [provider,open] of Object.entries(trackers)) for (const known of [true,false])
  test(`${provider}: an assignee the preview did not reach, ${known?'with':'without'} an account in Taskcup, is not lost`,async t=>{
    const remote=await open(t),{f,site,preview,start}=await previewed(t,provider,remote);
    const {rows:[admin]}=await f.db.pool.query<{id:string;email:string}>('SELECT id,email FROM users WHERE id=$1',[f.admin.id]);
    remote.fill(150,{name:lateName,email:known?admin!.email:'nobody@example.test'});
    remote.limit(remote.few);
    const shown=await response<ProjectSyncPreview>(await preview(),200);
    assert.equal(shown.partial,'issues');
    assert.deepEqual(matched(shown),[],'the sample does not show the person');
    remote.limit(undefined);
    await response(await start(shown),200);
    const row=await until(async()=>{
      const {rows:[saved]}=await f.db.pool.query<{site:string;remote:string;assignee:string|null}>(`SELECT b.site_id AS site,b.remote_id AS remote,i.assignee_id AS assignee
        FROM peer_project_passes p JOIN peer_sync_bindings b ON b.site_id=p.site_id JOIN issues i ON i.id=b.issue_id
        JOIN peer_project_issue_versions v ON v.binding_id=b.id WHERE p.source_site_id=$1 AND p.phase='changes' AND v.source_assignee->>'name'=$2`,[site.id,lateName]);
      return saved;
    },'the last task was not transferred',120_000);
    assert.equal(row.assignee,known?admin!.id:null);
    const {rows:reports}=await f.db.pool.query<{values:string[]}>(`SELECT lost_values AS values FROM peer_project_reports
      WHERE site_id=$1 AND remote_id=$2 AND reason='unmapped'`,[row.site,row.remote]);
    assert.deepEqual(reports,known?[]:[{values:[lateName]}]);
    remote.limit(remote.few);
    assert.deepEqual(matched(await response<ProjectSyncPreview>(await preview(),200)),[known?admin!.id:null],'the settings show the person');
  });
