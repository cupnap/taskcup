import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Readable} from 'node:stream';
import {OutboundClient} from '../src/core/outbound';
import {PeerSyncStore} from '../src/modules/peer-sync/sync-store';
import {GitLabClient} from '../src/modules/peer-sync/providers/gitlab-project-http';
import {YouTrackClient} from '../src/modules/peer-sync/providers/youtrack-http';
import {created} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';
import {SourceFailure,type ProjectSource} from '../src/modules/peer-sync/project-source';
import {DetailedSource,prepared,ordered,recover,windows,elapse} from './fixtures/project-recovery';

const batchOf=(source:DetailedSource):NonNullable<ProjectSource['beginAttachments']>=>async(project,issue)=>({
  read:(id)=>source.attachment(project,issue,id),
  async verify() {source.calls.push({operation:'verify',cursor:null});},
});

for (const batch of [false,true]) test('files downloaded before a Retry-After stay'+(batch?' once the source confirmed them':''),async t=>{
  const source=new DetailedSource(1);
  source.comments=false;
  const f=await prepared(t,source,{attachments:12});
  const names=Array.from({length:12},(_,i)=>'box-'+String(i).padStart(2,'0'));
  source.details=async()=>({items:names.map(id=>({id,kind:'attachment' as const,name:id+'.txt',mediaType:'text/plain',size:3,
    created,updated:created,author:null})),next:null});
  // The source serves three files between its pauses.
  let served=0,downloads=0;
  const download=source.attachment.bind(source);
  source.attachment=async(...args)=>{
    if (served===3) {served=0;throw new SourceFailure('retry',60_000);}
    served++;
    downloads++;
    return download(...args);
  };
  if (batch) Object.assign(source,{beginAttachments:batchOf(source)});
  await recover(f);
  await f.idle();
  if (!batch) assert.equal((await f.db.pool.query('SELECT FROM issue_attachments')).rowCount,3);
  await elapse(f,60,6);
  assert.deepEqual((await f.db.pool.query('SELECT name FROM issue_attachments ORDER BY name')).rows.map(r=>r.name),names.map(n=>n+'.txt'));
  assert.ok(downloads<=(batch?15:12),'a saved file is not downloaded again: '+downloads);
  assert.equal((await f.db.pool.query('SELECT FROM peer_project_recovery_pages')).rowCount,0);
});

test('a long list of files is saved in portions without repeating a download',async t=>{
  const source=new DetailedSource(1);
  source.comments=false;
  const f=await prepared(t,source,{attachments:20});
  const before=(await f.status())?.problems;
  const client=new YouTrackClient(f.app.get(PeerSyncStore),{id:f.site.id,projectId:f.main.id,baseUrl:'https://warehouse.example',
    provider:'youtrack',version:1,available:true,oauthPeerId:null},'fixture',new AbortController().signal);
  let downloads=0;
  t.mock.method(OutboundClient.prototype,'download',async()=>{
    downloads++;
    return {status:200,headers:{},stream:Readable.from([Buffer.from('abc')])};
  });
  source.details=async()=>({items:Array.from({length:20},(_,i)=>({id:'74-'+i,kind:'attachment' as const,name:i+'.txt',
    mediaType:'text/plain',size:3,created,updated:created,author:null})),next:null});
  source.attachment=async(_project,_issue,id)=>client.download('/api/files/'+id,3);
  await recover(f);
  await f.idle();
  await windows(f,6);
  assert.equal(downloads,20);
  assert.equal((await f.db.pool.query('SELECT FROM issue_attachments')).rowCount,20);
  assert.equal((await f.db.pool.query('SELECT FROM peer_project_recovery_pages')).rowCount,0);
  assert.deepEqual((await f.status())?.problems,before);
});

test('a confirmed loss of issue access during recovery still hides the issue',async t=>{
  const source=new DetailedSource(1);
  const f=await prepared(t,source,{comments:1});
  source.broken=(await ordered(f))[0]!;
  source.fail=()=>new SourceFailure('unavailable');
  source.readIssue=async()=>{throw new SourceFailure('unavailable');};
  await recover(f);
  await f.idle();
  await windows(f,3);
  assert.equal((await f.rows())[0]?.state,'remote-unavailable');
});

test('GitLab minute headers limit background calls even on a manual wake',async t=>{
  const source=new DetailedSource(6,6);
  const f=await prepared(t,source,{comments:1},'gitlab');
  const client=new GitLabClient({id:f.site.id,projectId:f.main.id,baseUrl:'https://warehouse.example',
    provider:'gitlab',version:1,available:true,oauthPeerId:null},f.app.get(PeerSyncStore),'fixture',new AbortController().signal);
  let requests=0;
  t.mock.method(OutboundClient.prototype,'request',async()=>{
    requests++;
    return {status:200,headers:{'ratelimit-limit':'8','ratelimit-remaining':String(8-requests)},body:Buffer.from('[]')};
  });
  const details=source.details.bind(source);
  source.details=async(...args)=>{
    await client.get('/projects/417/issues/1/notes');
    return details(...args);
  };
  await recover(f);
  await f.idle();
  await f.wake();
  await f.idle();
  assert.equal(requests,2);
});

test('a transport failure on one recovery page yields to the next issue',async t=>{
  const source=new DetailedSource(2,2);
  const f=await prepared(t,source,{comments:1});
  const [first]=await ordered(f);
  const client=new YouTrackClient(f.app.get(PeerSyncStore),{id:f.site.id,projectId:f.main.id,baseUrl:'https://warehouse.example',
    provider:'youtrack',version:1,available:true,oauthPeerId:null},'fixture',new AbortController().signal);
  t.mock.method(OutboundClient.prototype,'request',async()=>{throw new Error('connection reset');});
  const details=source.details.bind(source);
  source.details=async(...args)=>{
    if (args[1].id===first) await client.get('issues/'+first+'/comments',new URLSearchParams());
    return details(...args);
  };
  await recover(f);
  await until(async()=>source.calls.some(c=>c.operation.startsWith('comment:') && c.operation!=='comment:'+first)
    && (await f.db.pool.query('SELECT FROM issue_comments')).rowCount||undefined,'second issue was blocked');
  await f.idle();
  await windows(f,4);
  assert.equal((await f.db.pool.query('SELECT FROM issue_comments')).rowCount,1);
  assert.equal((await f.status())?.recoveryRemaining,undefined);
  assert.ok((await f.status())?.problems.some(p=>p.reason==='retry'));
});
