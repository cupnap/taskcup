import {test} from 'node:test';
import assert from 'node:assert/strict';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {sourceIssue} from './fixtures/project-sync-pass';
import {twoWay} from './fixtures/source-writeback';
import {until} from './fixtures/webhooks';

const pause=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));

// Event 1: the description write fails before it reaches the source (a 5xx without Retry-After); the pending intent stays.
// Event 2: a person edits the description in the source before the next turn. That edit is not the sent text, so it
// meets the Taskcup edit as a conflict instead of passing for the landed write.
test('a description write that never landed and a source edit made instead meet as a conflict',async t=>{
  const f=await twoWay(t);
  const id=sourceIssue(1).id;
  let failed=false;
  f.source.failWrite=(_id,patch)=>{
    if (failed || !patch.description) return undefined;
    failed=true;
    f.source.remote.set(id,{markdown:'Правка описания в источнике',updated:new Date().toISOString()});
    return new SourceFailure('retry');
  };
  await f.describe('Правка описания в **Taskcup**');
  await until(()=>failed||undefined,'the write was not attempted',20_000);
  const reads=f.source.reads.length;
  await until(async()=>f.source.reads.length>reads && (await f.issueRow()).parked||undefined,'the next turn did not settle the issue',30_000);
  await pause(3000);
  const row=await f.issueRow(),remote=f.source.remote.get(id)!.markdown!;
  const conflicts=await f.conflicts();
  const taskcupTook=row.description.includes('в источнике');
  const sourceTook=f.source.patches.some(p=>p.description);
  assert.ok(taskcupTook || sourceTook || conflicts.length,
    `silent divergence: Taskcup="${row.description}" source="${remote}" state=${row.state} parked=${row.parked} conflicts=${JSON.stringify(conflicts)}`);
});

// Field A edited in Taskcup, field B edited in the source between turns: both must arrive on the other side.
test('a Taskcup title edit and a source description edit between turns both arrive',async t=>{
  const f=await twoWay(t);
  const id=sourceIssue(1).id;
  f.source.remote.set(id,{markdown:'Описание из источника',updated:new Date(Date.now()-30_000).toISOString()});
  await f.patch('/issues/SHOP-1',{title:'Название из Taskcup'});
  await until(()=>f.source.patches.find(p=>p.title==='Название из Taskcup'),'the title did not reach the source',20_000);
  const row=await until(async()=>{
    const current=await f.issueRow();
    return current.description==='Описание из источника' && current.parked?current:undefined;
  },'the source description did not arrive',20_000);
  assert.equal(row.title,'Название из Taskcup');
  assert.equal(f.source.remote.get(id)!.markdown,'Описание из источника','the Taskcup write did not overwrite the source description');
  assert.deepEqual(await f.conflicts(),[]);
});

// Event 1: the source rejects the title with a plain HTTP 422 (GitHub answers so for a title over 256 characters).
// Event 2: the user then edits only the description. The later write still carries the rejected title; the source
// takes the description written on its own and the title stays reported.
test('one field rejected with a plain 422 does not block later edits of the other fields',async t=>{
  const f=await twoWay(t);
  f.source.failWrite=(_id,patch)=>patch.title!==undefined && patch.title.length>200?new SourceFailure('invalid-response',undefined,'http-422'):undefined;
  await f.patch('/issues/SHOP-1',{title:'Д'.repeat(240)});
  await until(async()=>(await f.issueRow()).parked && f.source.writes>0||undefined,'the rejected write was not settled',20_000);
  await f.describe('Новое описание после отказа');
  const delivered=await until(async()=>f.source.patches.find(p=>p.description)
    ?? ((await f.issueRow()).parked && f.source.writes>1?{writes:f.source.writes,row:await f.issueRow()}:undefined),'neither delivered nor parked',20_000);
  assert.ok('description' in delivered,`the description edit was not written: ${JSON.stringify(delivered)}`);
  assert.equal(delivered.title,undefined,'the refused title is not sent with it');
  const warnings=async()=>(await f.db.pool.query<{warnings:string[]}>(`SELECT r.warning_codes AS warnings FROM peer_project_reports r
    JOIN peer_project_passes p ON p.site_id=r.site_id WHERE p.source_site_id=$1 AND r.reason='writeback-failed'`,[f.site.id])).rows[0]?.warnings;
  await until(async()=>(await warnings())?.join()==='title:http-422'||undefined,'the refused title was not reported by name',20_000)
    .catch(async error=>assert.fail(String(error)+': '+JSON.stringify(await warnings())));
  assert.equal((await f.issueRow()).state,'field-conflict','the issue shows that its title is out of step with the source');
});
