import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {Issue} from '@taskcup/shared';
import {IssueAttachments} from '../src/modules/issues';
import {RetroscanWorker} from '../src/modules/security-detect/retroscan';
import {alertsOf,detectionSettings,manualScanQueue,securityAdmin,uploadAttachment,type Fixture} from './fixtures/security-detect';
import {absentParser,office,scan,storedAlert,unreachedDocuments} from './fixtures/unchecked-documents';
import {issueFixture,response} from './issues-fixture';

const resolved = {status:'resolved',unscanned:null,classifications:[]};
const ready = (f:Fixture) => f.db.pool.query("UPDATE security_detect_attachment_scans SET ready_at=now() WHERE status='queued'");
const later = (f:Fixture,id:string) => f.db.pool.query(
  "UPDATE security_detect_attachment_scans SET ready_at=now()+interval '1 hour' WHERE attachment_id=$1",[id]);

// A retroscan of the project that has queued the files of the issue.
async function retroscan(f:Fixture) {
  const worker = f.app.get(RetroscanWorker);
  await worker.onModuleDestroy();
  await f.db.pool.query('UPDATE security_detect_retroscans SET ready_at=now()');
  while (await worker.advance()) { /* finish the previous one */ }
  const {status} = await f.request(f.admin,'/admin/security-detect/retroscans','POST',{projectId:f.main.id});
  assert.ok(status===201 || status===409,'retroscan '+status);
  while (await worker.advance()) { /* queue every file */ }
}

test('L2 a file checked clean by a retroscan does not hold the shared alert when the other file is restarted later',async t=>{
  const {f,queue,ids:[first,second],restart,unchecked,alerts} = await unreachedDocuments(t,['hiddenfield.docx','split-white.docx']);
  await retroscan(f);
  await later(f,second!);
  await queue.drain();
  assert.equal((await scan(f,first!))?.status,'scanned');
  assert.deepEqual(await alerts(),[unchecked],'the second file is still unchecked');
  // The parser is lost again: the second file stays unchecked after the retroscan.
  const socket = process.env.SECURITY_DETECT_EXTRACT_SOCKET;
  process.env.SECURITY_DETECT_EXTRACT_SOCKET = absentParser;
  for (let round=0;round<6;round++) { await ready(f); await queue.drain(); }
  process.env.SECURITY_DETECT_EXTRACT_SOCKET = socket;
  assert.equal((await scan(f,second!))?.reason,'extractorUnavailable');
  assert.deepEqual(await alerts(),[unchecked]);
  await restart(second!);
  await queue.drain();
  assert.deepEqual(await alerts(),[resolved]);
});

test('L2 a retroscan that checks the last file after a restart of the other resolves the shared alert',async t=>{
  const {f,queue,ids:[first],restart,unchecked,alerts} = await unreachedDocuments(t,['hiddenfield.docx','split-white.docx']);
  await restart(first!);
  await queue.drain();
  assert.deepEqual(await alerts(),[unchecked]);
  await retroscan(f);
  await queue.drain();
  assert.deepEqual(await alerts(),[resolved]);
});

test('L2 a single unchecked file checked clean by a retroscan resolves its alert',async t=>{
  const {f,queue,ids:[file],alerts} = await unreachedDocuments(t,['hiddenfield.docx']);
  await retroscan(f);
  await queue.drain();
  assert.equal((await scan(f,file!))?.status,'scanned');
  assert.deepEqual(await alerts(),[resolved]);
});

for (const [name,left] of [['enc.odt',{unscanned:'encrypted',classifications:[]}],['header.odt',{unscanned:null,classifications:['accessToken']}]] as const)
  test('L2 what a retroscan finds in unchecked files is named by their alert, which stays open: '+name,async t=>{
    const {f,queue,alerts} = await unreachedDocuments(t,['hiddenfield.docx',name]);
    await retroscan(f);
    await queue.drain();
    assert.deepEqual(await alerts(),[{status:'open',...left}]);
  });

test('L2 a retroscan of an unchecked file reports its token although the old alert was closed',async t=>{
  const {f,queue,alerts} = await unreachedDocuments(t,['header.odt']);
  const [alert] = await alertsOf(f,'dlp');
  await response(await f.request(f.admin,'/admin/security-detect/alerts/'+alert!.id,'PATCH',{status:'resolved',version:alert!.version}),200);
  await retroscan(f);
  await queue.drain();
  assert.deepEqual((await alerts()).map(({status,classifications})=>({status,classifications})),
    [{status:'resolved',classifications:[]},{status:'open',classifications:['accessToken']}]);
});

test('two restarts finish at the same time on several connections',async t=>{
  const {f,queue,ids,restart,alerts} = await unreachedDocuments(t,['hiddenfield.docx','split-white.docx']);
  for (const id of ids) await restart(id);
  for (let round=0;round<2;round++) await Promise.all([queue.slice(),queue.slice(),queue.slice()]);
  await queue.drain();
  for (const id of ids) assert.equal((await scan(f,id))?.status,'scanned');
  assert.deepEqual(await alerts(),[resolved]);
});

const generator = (seed:number) => () => (seed = (Math.imul(seed,1664525)+1013904223)>>>0)/4294967296;
type World = {f:Fixture;queue:Awaited<ReturnType<typeof manualScanQueue>>;parser:(up:boolean)=>void;random:()=>number};

async function settle({f,queue}:World) {
  for (let round=0;round<6;round++) { await queue.drain(); await ready(f); }
}

async function attached({f}:World,seed:number,names:string[]) {
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Протоколы '+seed}),201);
  const ids:string[] = [];
  for (const name of names) {
    const {id} = await uploadAttachment(f,issue.key,name,office(name));
    for (let attempt=0;attempt<200 && !await scan(f,id);attempt++) await delay(25);
    ids.push(id);
  }
  return {issue,ids};
}

async function remove({f}:World,issue:Issue,id:string) {
  const {status} = await f.request(f.member,'/issues/'+issue.key+'/attachments/'+id,'DELETE');
  for (let attempt=0;attempt<200;attempt++) {
    try {
      const file = await f.app.get(IssueAttachments).openFile(id,new AbortController().signal);
      await file.close();
    } catch { break; }
    await delay(25);
  }
  return status;
}

// One random story of a few files: the parser comes and goes, files are restarted, rescanned and deleted,
// checking is switched, the alert is closed and reopened. At the end every remaining file is checked.
async function story(world:World,seed:number) {
  const {f,queue,parser,random} = world;
  const pick = (count:number) => Math.floor(random()*count);
  const names = Array.from({length:2+pick(3)},()=>['hiddenfield.docx','split-white.docx','header.odt','enc.odt'][pick(4)]!);
  const closing = seed%3===0;
  const trace:string[] = [];
  const statuses:number[] = [];
  const deleted = new Set<string>();
  let enabled = true;
  await detectionSettings(f,{dlpEnabled:true,alertOnPartialScan:true});
  parser(false);
  const {issue,ids} = await attached(world,seed,names);
  await settle(world);
  const restart = async (id:string) => {
    const {status} = await f.request(f.admin,'/admin/security-detect/attachment-scans/'+id+'/retry','POST');
    statuses.push(status);
  };
  const setAlert = (status:string,from='%') => f.db.pool.query(
    "UPDATE security_detect_alerts SET status=$2,version=version+1 WHERE issue_id=$1 AND kind='dlp' AND status LIKE $3",[issue.id,status,from]);
  const steps:Record<string,(id:string)=>Promise<unknown>> = {
    restart,
    again:restart,
    parser:async () => parser(random()<0.5),
    drain:() => settle(world),
    slice:() => queue.slice(),
    delete:async id => { if (!deleted.has(id) && random()<0.5) { deleted.add(id); statuses.push(await remove(world,issue,id)); } },
    toggle:async () => { enabled = !enabled; await detectionSettings(f,{dlpEnabled:enabled}); },
    retroscan:() => retroscan(f),
    close:async () => { await (closing && setAlert(random()<0.5 ? 'resolved' : 'investigating')); },
  };
  for (let step=0;step<10;step++) {
    const name = Object.keys(steps)[pick(Object.keys(steps).length)]!;
    trace.push(name);
    await steps[name]!(ids[pick(ids.length)]!);
  }
  if (closing) await setAlert('investigating','resolved');
  await detectionSettings(f,{dlpEnabled:true});
  parser(true);
  await settle(world);
  for (const id of ids) if (!deleted.has(id)) await restart(id);
  await settle(world);
  const scans = await Promise.all(ids.map(id=>scan(f,id)));
  const alerts = await storedAlert(f,issue.id);
  const open = alerts.filter(alert=>alert.status!=='resolved');
  const unchecked = scans.some(row=>row?.status==='unscanned' && row.reason!=='deleted');
  const found = scans.some(row=>row?.labels.length);
  const broken:string[] = [];
  if (unchecked && !open.some(alert=>alert.unscanned)) broken.push('an unchecked file without an open alert');
  if (found && !alerts.some(alert=>alert.classifications.length)) broken.push('a token no alert names');
  if (!unchecked && !found && !deleted.size && !closing && open.length) broken.push('every file is clean, an alert is open');
  assert.ok(statuses.every(status=>status<500),'seed '+seed);
  return broken.length ? [{seed,names,trace,scans,alerts,broken}] : [];
}

test('no order of outages, restarts, retroscans, deletions and switches leaves a wrong alert',async (t:TestContext)=>{
  const socket = process.env.SECURITY_DETECT_EXTRACT_SOCKET;
  t.after(()=>{ process.env.SECURITY_DETECT_EXTRACT_SOCKET = socket; });
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const parser = (up:boolean) => { process.env.SECURITY_DETECT_EXTRACT_SOCKET = up ? socket : absentParser; };
  const broken:unknown[] = [];
  for (let seed=1;seed<=12;seed++) broken.push(...await story({f,queue,parser,random:generator(seed*7919)},seed));
  assert.deepEqual(broken,[]);
});
