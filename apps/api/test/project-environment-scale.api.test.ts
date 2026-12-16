import assert from 'node:assert/strict';
import {test} from 'node:test';
import {passFixture,PassSource,sourceIssue} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';
import type {SourceIssueIdentity} from '../src/modules/peer-sync/project-source';

test('20,000 issues with ten fields and ten historical changes per issue use bounded pages',async t=>{
  const count=20_000,width=100,samples:number[]=[];
  const fields=Array.from({length:10},(_,i)=>({id:'f'+i,name:'Measurement '+i,kind:'number' as const,global:false}));
  let historyRequests=0,largest=0;
  const source=Object.assign(new PassSource(count,width),{
    capabilities:{changes:'cursor' as const,webhooks:false,writeBack:false,issueParticipants:true,environment:['fields','history'] as const},
    environment:async()=>({fields}),
    issue:(n:number)=>({...sourceIssue(n),environment:{fields:Object.fromEntries(fields.map((f,i)=>[f.id,n+i]))}}),
    history:async(_project:unknown,issues:SourceIssueIdentity[])=>{
      largest=Math.max(largest,issues.length);historyRequests++;
      return {items:issues.flatMap(issue=>Array.from({length:10},(_,i)=>({id:issue.id+'-'+i,issueId:issue.id,
        author:null,created:new Date(Date.UTC(2019,0,i+1)).toISOString(),changes:[{field:'title',from:String(i),to:String(i+1)}]}))),next:null};
    },
  });
  const f=await passFixture(t,source);
  await f.start(()=>{
    source.calls.length=0;historyRequests=0;
    source.before=async(operation,cursor)=>{
      if(operation==='issues' && Number(cursor)%1000===0) samples.push(process.memoryUsage.rss());
    };
  });
  const pass=await until(async()=>{
    const row=await f.healthy();
    if (Number(row?.processed)>1000) assert.ok(historyRequests>0,'completed pages must be drained before advancing');
    return row?.phase==='changes'&&!row.lease?row:undefined;
  },'the complete project did not reach catch-up',600_000);
  const local=(await f.status())!.projectId;
  const totals=async()=>(await f.db.pool.query<{fields:number;history:number}>(`SELECT
    (SELECT count(*)::int FROM customfield_values v JOIN issues i ON i.id=v.issue_id WHERE i.project_id=$1) AS fields,
    (SELECT count(*)::int FROM issue_history h JOIN issues i ON i.id=h.issue_id WHERE i.project_id=$1 AND h.created_at<'2020-01-01') AS history`,[local])).rows[0];
  const final=await until(async()=>{const r=await totals();return r?.history===count*10?r:undefined;},'incomplete issue history',30_000);
  assert.deepEqual(final,{fields:count*10,history:count*10});
  assert.equal(Number(pass.processed),count);
  assert.ok(largest<=width);
  assert.equal(historyRequests,Math.ceil(count/width));
  assert.equal(source.calls.filter(c=>c.operation==='issues').length,Math.ceil(count/width));
  const growth=Math.max(...samples.slice(-5))-Math.max(...samples.slice(6,11));
  t.diagnostic('RSS MiB per 1,000 issues: '+samples.map(n=>Math.round(n/1048576)).join(', '));
  t.diagnostic('history requests='+historyRequests+', maximum issues per request='+largest);
  assert.ok(samples.length>=19 && growth<96*1048576,'retained RSS grew by '+Math.round(growth/1048576)+' MiB after warm-up');
});
