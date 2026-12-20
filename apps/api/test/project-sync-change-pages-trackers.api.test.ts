import assert from 'node:assert/strict';
import {test} from 'node:test';
import {OutboundClient} from '../src/core/outbound';
import type {ProjectSource,SourceIssue} from '../src/modules/peer-sync/project-source';
import {jiraSite,passFixture} from './fixtures/project-sync-pass';
import {connected,trackers} from './fixtures/source-trackers';
import {until,withWebhookEnv} from './fixtures/webhooks';

const title='Receive by Friday';

// The connection itself is real; only the page of changes always has the first transferred issue with a new title.
function withChange(origin:ProjectSource,after:()=>void):ProjectSource {
  let first:SourceIssue|undefined;
  return Object.assign(Object.create(origin) as ProjectSource,{
    // Here one connection serves the preview and the transfer, so a share of requests for the first would bind the second.
    limitPreview:undefined,
    issues:async(...input:Parameters<ProjectSource['issues']>)=>{
      const page=await origin.issues(...input);
      first??=page.items.find(issue=>issue.availability==='available' && !issue.parent);
      return page;
    },
    changes:async(...input:Parameters<ProjectSource['changes']>)=>{
      const page=await origin.changes(...input);
      after();
      return {...page,items:first?.availability==='available'?[{...first,title}]:[]};
    },
  });
}

// These two read the whole project each time: every page of it is stored at once, with the catalogue read before it.
const rescanned=['monday','trello'];
for (const [provider,{setup}] of Object.entries(trackers).filter(([provider])=>!rescanned.includes(provider))) {
  test(provider+' keeps the changes it answered with when every next request gets 429',async t=>{
    withWebhookEnv(t);
    const remote=await setup(t);
    let limited=false,refused=0,origin:ProjectSource|undefined;
    const request=OutboundClient.prototype.request;
    const source=new Proxy({} as ProjectSource,{get:(_target,name)=>Reflect.get(origin!,name) as unknown,has:(_target,name)=>Reflect.has(origin!,name)});
    const f=await passFixture(t,source,{...jiraSite,remoteProject:remote.project.id},
      async app=>{origin=withChange(await connected(app,provider,remote),()=>{limited=true;});});
    t.mock.method(OutboundClient.prototype,'request',async function (this:OutboundClient,...input:Parameters<typeof request>) {
      const reply=await request.apply(this,input);
      if (!limited) return reply;
      refused++;
      return {...reply,status:429,headers:{...reply.headers,'retry-after':'60'}};
    });
    await f.start();
    await until(async()=>{
      const pass=await f.passRow();
      return limited && pass && !pass.lease && pass.remaining>30 || undefined;
    },'the transfer does not wait',30_000);
    assert.ok(refused,'the source was asked for more');
    assert.ok((await f.rows()).some(row=>row.title===title),'the page is lost');
  });
}
