import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import {connectGitHubProjectSource} from '../src/modules/peer-sync/providers/github-project';
import {PeerSyncStore,type SyncSite} from '../src/modules/peer-sync/sync-store';
import {githubFixture,project,token} from './fixtures/project-source-github';
import {withWebhookEnv} from './fixtures/webhooks';
import {issueFixture} from './issues-fixture';

async function github(t:TestContext) {
  withWebhookEnv(t);
  const local=await issueFixture(t);
  const remote=await githubFixture(t);
  const site:SyncSite={id:randomUUID(),projectId:local.main.id,baseUrl:remote.api,provider:'github',version:1,available:true,oauthPeerId:null};
  const source=await connectGitHubProjectSource(local.app.get(PeerSyncStore),site,{kind:'token',token},new AbortController().signal);
  return {source,...remote};
}

// Many issues share one second (a bulk edit or an import), so the scan pages that second by offset. One issue of a page
// already read is edited before the next page is served and moves to the end of the order.
test('a GitHub snapshot keeps every issue when one already read is edited while it pages one busy second by offset',async t=>{
  const {source,state}=await github(t);
  const second=Date.parse('2025-01-17T10:00:00Z');
  const at=(ms:number)=>new Date(ms).toISOString().replace('.000Z','Z');
  state.drafts=Array.from({length:120},(_,index)=>({number:index+1,title:'Ячейка '+String(index+1),body:null,updated:at(second)}));
  state.pageSize=10;
  let offsetPages=0;
  state.afterPage=page=>{
    if (page!==2 || ++offsetPages!==1) return;
    state.drafts.find(draft=>draft.number===3)!.updated=at(second+3*3600_000);
  };
  const seen=new Set<number>();
  let page:string|null=null;
  for (let turns=0;turns<200;turns++) {
    const result:Awaited<ReturnType<typeof source.issues>>=await source.issues(project,{page,watermark:null},{projectKey:project.key,previewDetails:true});
    for (const item of result.items) seen.add(Number(item.key.slice(item.key.lastIndexOf('-')+1)));
    page=result.next;
    if (page===null) break;
  }
  const missing=Array.from({length:120},(_,i)=>i+1).filter(n=>!seen.has(n));
  t.diagnostic('issues the snapshot never delivered: '+JSON.stringify(missing));
  assert.deepEqual(missing,[],'every issue of the repository must reach the snapshot');
});

// A bulk edit (labels on many issues at once) touches more issues already read than one page holds before the next page
// is served: all of them move to the end, and the rest shift back by more than a page.
test('a GitHub snapshot keeps every issue when more issues already read than a page holds are edited while it pages one busy second',async t=>{
  const {source,state}=await github(t);
  const second=Date.parse('2025-01-17T10:00:00Z');
  const at=(ms:number)=>new Date(ms).toISOString().replace('.000Z','Z');
  state.drafts=Array.from({length:120},(_,index)=>({number:index+1,title:'Ячейка '+String(index+1),body:null,updated:at(second)}));
  state.pageSize=10;
  let edited=false;
  state.afterPage=page=>{
    if (page!==3 || edited) return;
    edited=true;
    for (const draft of state.drafts.filter(draft=>draft.number<=25)) draft.updated=at(second+3*3600_000);
  };
  const seen=new Set<number>();
  let page:string|null=null;
  for (let turns=0;turns<200;turns++) {
    const result:Awaited<ReturnType<typeof source.issues>>=await source.issues(project,{page,watermark:null},{projectKey:project.key,previewDetails:true});
    for (const item of result.items) seen.add(Number(item.key.slice(item.key.lastIndexOf('-')+1)));
    page=result.next;
    if (page===null) break;
  }
  const missing=Array.from({length:120},(_,i)=>i+1).filter(n=>!seen.has(n));
  t.diagnostic('issues the snapshot never delivered: '+JSON.stringify(missing));
  assert.deepEqual(missing,[],'every issue of the repository must reach the snapshot');
});
