import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {test,type TestContext} from 'node:test';
import type {ProjectSyncMapping,ProjectSyncPreview} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';
import {until,withWebhookEnv} from './fixtures/webhooks';
import {GitLabClient} from '../src/modules/peer-sync/providers/gitlab-project-http';
import {gitlabProjectFixture,sourceProject} from './fixtures/project-source-gitlab';
import {randomUUID} from 'node:crypto';
import {RedmineTransport} from '../src/modules/peer-sync/providers/redmine-http';
import {connectRedmineProjectSource} from '../src/modules/peer-sync/providers/redmine-project';
import {PeerSyncStore,type SyncSite} from '../src/modules/peer-sync/sync-store';
import {issueRow,redmineFixture,sourceProject as redmineProject} from './fixtures/project-source-redmine';

const token={kind:'token' as const,token:'gitlab-read-api'};

async function slowGitLab(t:TestContext,issues:number,linkDelayMs:number) {
  withWebhookEnv(t);
  const {base,state}=await gitlabProjectFixture(t);
  const first=Date.parse('2025-01-17T11:24:31.123Z');
  state.issues=Array.from({length:issues},(_,index)=>state.data.issue(9000+index,index+1,{title:'Pallet '+String(index+1),
    created_at:new Date(first+index*1000).toISOString(),updated_at:new Date(first).toISOString()}));
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const sites='/projects/'+f.main.id+'/peer-sites';
  const site=await response<{id:string}>(await f.request(f.admin,sites,'POST',{provider:'gitlab',name:'Warehouse GitLab',baseUrl:'https://gitlab.example'}),201);
  await f.db.pool.query('UPDATE peer_sites SET base_url=$2 WHERE id=$1',[site.id,base]);
  const path=sites+'/'+site.id;
  await response(await f.request(f.admin,path+'/sync','PUT',{enabled:false,version:0,syncComments:false,syncAttachments:false,syncWorklogs:false,
    statuses:[],actorId:null,credential:token}),200);
  const action=path+'/project-sync',selection={remoteProject:sourceProject.id};
  const preview=await response<ProjectSyncPreview>(await f.request(f.admin,action+'/preview','POST',selection),200);
  const mapping:ProjectSyncMapping={statuses:{},types:{},priorities:{},people:{}};
  for (const kind of ['statuses','types','priorities'] as const) for (const value of preview.options[kind]) {
    const match=value.suggested??(value.requiresMapping?undefined:preview.targets[kind].find(entry=>entry.name.toLowerCase()===value.name.toLowerCase())?.id);
    if (match) mapping[kind][value.id]=match;
  }
  const get=GitLabClient.prototype.get;
  t.mock.method(GitLabClient.prototype,'get',async function(this:GitLabClient,route:string) {
    if (route.endsWith('/links')) await delay(linkDelayMs);
    return get.call(this,route);
  });
  await response(await f.request(f.admin,action+'/start','POST',{...selection,mapping}),200);
  const pass=async()=>(await f.db.pool.query<{phase:string;processed:string;failures:number;problem:string|null}>(`SELECT phase,processed::text,failures,
    last_problem AS problem FROM peer_project_passes WHERE source_site_id=$1`,[site.id])).rows[0];
  const numbers=async()=>(await f.db.pool.query<{number:number}>(`SELECT i.number FROM issues i JOIN peer_sync_bindings b ON b.issue_id=i.id
    JOIN peer_project_passes p ON p.site_id=b.site_id WHERE p.source_site_id=$1 ORDER BY i.number`,[site.id])).rows.map(row=>row.number);
  return {pass,numbers};
}

// A self-managed GitLab that answers each request in 0.7 s: a full page of 100 issues reads 100 link lists.
test('a GitLab page of 100 issues on a source answering in 0.7 s finishes within the worker budget',{timeout:240_000},async t=>{
  const {pass}=await slowGitLab(t,100,700);
  const began=Date.now();
  const outcome=await until(async()=>{
    const row=await pass();
    if (row && (Number(row.processed)>0 || Date.now()-began>170_000)) return row;
    return undefined;
  },'the pass must either write the page or keep failing',200_000);
  t.diagnostic('after '+String(Math.round((Date.now()-began)/1000))+' s: '+JSON.stringify(outcome));
  assert.ok(Number(outcome.processed)>0,'the first page was never written: '+JSON.stringify(outcome));
});

// A page whose link lists take longer than the worker allows one call is committed in parts, each part resuming after the last
// issue written, so the scan neither repeats the page forever nor skips an issue.
test('a GitLab page slower than the worker budget is written in parts without losing an issue',{timeout:240_000},async t=>{
  const {pass,numbers}=await slowGitLab(t,30,8000);
  const began=Date.now();
  const partial=await until(async()=>{
    const row=await pass();
    return row && (Number(row.processed)>0 || Date.now()-began>100_000)?row:undefined;
  },'the first part must be written',120_000);
  const firstPart=(await numbers()).length;
  t.diagnostic('first part after '+String(Math.round((Date.now()-began)/1000))+' s: '+JSON.stringify(partial)+' issues '+String(firstPart));
  assert.ok(firstPart>0 && firstPart<30,'the slow page must be written in parts: '+JSON.stringify(partial));
  const all=await until(async()=>{
    const row=await pass();
    return row?.phase==='changes'?numbers():undefined;
  },'the snapshot must finish',120_000);
  assert.deepEqual(all,Array.from({length:30},(_,index)=>index+1));
});

// Redmine lists issues without their notes, files and relations, so every issue of a page is read on its own.
// Each read here costs 7 s of the source clock: a page of ten such issues needs more than one worker call.
test('a Redmine page slower than the worker budget is delivered in parts that resume after the last issue read',async t=>{
  withWebhookEnv(t);
  const local=await issueFixture(t);
  const {base,state}=await redmineFixture(t);
  for (let id=105;id<=110;id++) state.extra.push(issueRow(id,{subject:'Стеллаж '+String(id)}) as never);
  const site:SyncSite={id:randomUUID(),projectId:local.main.id,baseUrl:base,provider:'redmine',version:1,available:true,oauthPeerId:null};
  const source=await connectRedmineProjectSource(local.app.get(PeerSyncStore),site,{kind:'token',token:'fixture-key'},new AbortController().signal);
  const now=Date.now.bind(Date);
  let spent=0;
  t.mock.method(Date,'now',()=>now()+spent);
  const optional=RedmineTransport.prototype.optional;
  t.mock.method(RedmineTransport.prototype,'optional',async function(this:RedmineTransport,...args:Parameters<typeof optional>) {
    if (/^\/issues\/\d+\.json/u.test(String(args[0]))) spent+=7000;
    return optional.apply(this,args);
  });
  const calls:{ids:string[];spent:number}[]=[];
  let cursor={page:null as string|null,watermark:null as string|null};
  for (let call=0;call<10;call++) {
    const began=spent;
    const page=await source.issues(redmineProject,cursor,{projectKey:redmineProject.key});
    calls.push({ids:page.items.map(item=>item.id),spent:spent-began});
    cursor={page:page.next,watermark:page.watermark};
    if (page.next===null) break;
  }
  t.diagnostic(JSON.stringify(calls));
  assert.ok(calls.every(call=>call.spent<60_000),'every call must fit the worker budget: '+JSON.stringify(calls));
  assert.deepEqual(calls.flatMap(call=>call.ids).sort(),['101','102','103','104','105','106','107','108','109','110']);
});
