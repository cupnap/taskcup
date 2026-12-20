import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Readable} from 'node:stream';
import {SourceFailure,type SourceAttachmentBatch} from '../src/modules/peer-sync/project-source';
import {created} from './fixtures/project-sync-pass';
import {DetailedSource,elapse,prepared,recover} from './fixtures/project-recovery';

const refusals={
  'on download':()=>new SourceFailure('retry'),
  'on verification':()=>new SourceFailure('restricted-attachment'),
  'by a timeout':()=>new DOMException('The operation timed out','TimeoutError'),
  'by a Retry-After':()=>new SourceFailure('retry',60_000),
};
const all=(count:number)=>Array.from({length:count},(_,i)=>i);
const layouts:[string,number,number[],(keyof typeof refusals)[]][]=[
  ['the only file',1,[0],['on download','on verification','by a timeout','by a Retry-After']],
  ['all but the last of 5 files',5,all(4),['on download','on verification','by a timeout','by a Retry-After']],
  ['every other of 5 files',5,[1,3],['on download','on verification']],
  ['the first 50 of 51 files',51,all(50),['on download','on verification']],
  ['every third of 51 files',51,all(51).filter(i=>i%3===0),['on download','on verification','by a timeout','by a Retry-After']],
  ['the last of 51 files',51,[50],['on verification']],
];

for (const [title,count,refused,ways] of layouts) for (const way of ways) test('a source that refuses '+title+' '+way+' hides none of the others',async t=>{
  const source=new DetailedSource(1);
  source.comments=false;
  const f=await prepared(t,source,{attachments:count},'redmine');
  const ids=all(count).map(i=>'file-'+String(i).padStart(2,'0'));
  const closed=new Set(refused.map(i=>ids[i]!)),reads:string[]=[];
  source.details=async()=>({items:ids.map(id=>({id,kind:'attachment' as const,name:id+'.txt',mediaType:'text/plain',size:3,
    created,updated:created,author:null})),next:null});
  source.attachment=async(_project,_issue,id='')=>{
    reads.push(id);
    if (way!=='on verification' && closed.has(id)) throw refusals[way]();
    return Readable.from([Buffer.from('abc')]);
  };
  if (way==='on verification') Object.assign(source,{beginAttachments:async():Promise<SourceAttachmentBatch>=>{
    const read=new Set<string>();
    return {
      read:async id=>{read.add(id);return source.attachment!(undefined,undefined,id);},
      verify:async reject=>{for (const id of read) if (closed.has(id)) reject?.(id,refusals[way]() as SourceFailure);},
    };
  }});
  const saved=async()=>(await f.db.pool.query('SELECT name FROM issue_attachments ORDER BY name')).rows.map(r=>r.name);
  const open=ids.filter(id=>!closed.has(id)).map(id=>id+'.txt');
  await recover(f);
  await f.idle();
  // A pause or a timeout ends the attempt, so each refused file may cost one.
  const attempts=way.startsWith('by')?refused.length+1:Math.ceil(count/5);
  for (let i=0;i<attempts && (await saved()).length<open.length;i++) await elapse(f,300);
  assert.deepEqual(await saved(),open);
  for (let i=0;i<attempts && [...closed].some(id=>!reads.includes(id));i++) await elapse(f,300);
  assert.deepEqual([...closed].filter(id=>!reads.includes(id)),[],'every refused file was tried');
  const {rows}=await f.db.pool.query("SELECT remote_id::jsonb->>2 AS id FROM peer_project_reports WHERE remote_id LIKE '[%' AND reason=ANY($1)",
    [['retry','restricted-attachment']]);
  assert.deepEqual([...new Set(rows.map(r=>r.id))].sort(),[...closed],'every refused file is in the report');
  for (const id of ids) if (!closed.has(id)) assert.ok(reads.filter(r=>r===id).length<=(way==='on verification'?2:1),id+' is downloaded again');

  closed.clear();
  for (let i=0;i<attempts+12 && (await saved()).length<count;i++) await elapse(f,300);
  assert.deepEqual(await saved(),ids.map(id=>id+'.txt'),'refused files arrive once the source gives them');
});
