import {peerFixedSiteBases} from '@taskcup/shared';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {Readable} from 'node:stream';
import type {TestContext} from 'node:test';
import {SourceFailure,type SourceIssueIdentity,type SourceItem,type SourceProject} from '../../src/modules/peer-sync/project-source';
import {projectPassWork} from '../../src/modules/peer-sync/project-passes';
import {created,passFixture} from './project-sync-pass';
import {github,WritingSource} from './source-writeback';
import {until} from './webhooks';

// The passes of the test look as the previous release left them, and go through the upgrade again.
// Unless a test is about what the upgrade reads, the source of its pass counts as one that Taskcup wrote to.
export const upgrade=async(wroteBack=true)=>await readFile(resolve(__dirname,'../../migrations/peer-sync/4601_peer_sync_detail_recovery.sql'),'utf8')
  +`DELETE FROM peer_project_refused_details;
    UPDATE peer_project_passes SET checkpoint=checkpoint-'details',wrote_back=${wroteBack};`;
const note=(id:string,text:string)=>({id,kind:'comment' as const,body:{text,warnings:[]},created,updated:created,author:null,restricted:false});
const file=(id:string)=>({id,kind:'attachment' as const,name:id+'.txt',mediaType:'text/plain',size:3,created,updated:created,author:null});
const yt={...github,provider:'youtrack'};

// Details belong to their issue, as they do in every tracker.
export class DetailedSource extends WritingSource {
  ready=false;
  broken='';
  fail:()=>SourceFailure=()=>new SourceFailure('retry');
  brokenFile='';
  files:Record<string,string[]>={};
  comments=true;

  override async details(_p:SourceProject,issue:SourceIssueIdentity,kind:SourceItem['kind'],page:string|null) {
    this.calls.push({operation:kind+':'+issue.id,cursor:page});
    if (this.ready && this.broken===issue.id) throw this.fail();
    const all:SourceItem[]=!this.ready?[]:kind==='comment'?this.comments?[note('c'+issue.id,'Box '+issue.id)]:[]:kind==='attachment'?(this.files[issue.id]??[]).map(file):[];
    const index=Number(page??0);
    return {items:all.slice(index,index+1),next:index+1<all.length?String(index+1):null};
  }
  override async attachment(_p?:SourceProject,_i?:SourceIssueIdentity,id='') {
    if (id===this.brokenFile) throw new SourceFailure('restricted-attachment');
    return Readable.from([Buffer.from('abc')]);
  }
}
type F=Awaited<ReturnType<typeof passFixture<DetailedSource>>>;
export const refill=(f:Pick<F,'db'>)=>f.db.pool.query("UPDATE peer_project_recovery_limits SET next_at='-infinity'");
// Moves every timer of the transfer, so an outage lasts as long as it would on the wall clock.
export async function elapse(f:Pick<F,'db'|'passRow'>,minutes:number,steps=1) {
  const past="-$1::float8*interval '1 minute'";
  for (let i=0;i<steps;i++) {
    await f.db.pool.query('UPDATE peer_project_source_cooldowns SET retry_at=retry_at'+past,[minutes]);
    await f.db.pool.query('UPDATE peer_project_recovery_limits SET next_at=next_at'+past,[minutes]);
    await f.db.pool.query('UPDATE peer_project_recovery_pages SET retry_at=retry_at'+past+' WHERE attempts>0',[minutes]);
    await f.db.pool.query("UPDATE peer_project_detail_retries SET retry_at=retry_at"+past+" WHERE retry_at<'infinity'",[minutes]);
    await f.db.pool.query('UPDATE peer_project_refused_details SET retry_at=retry_at'+past,[minutes]);
    await f.db.pool.query('UPDATE peer_project_passes SET ready_at=ready_at'+past+',recovery_until=recovery_until'+past
      +',storage_retry_at=storage_retry_at'+past,[minutes]);
    f.db.wakeWork(projectPassWork);
    await until(async()=>{
      const pass=await f.passRow();
      return pass && (pass.state!=='running' || !pass.lease && pass.remaining>1.5)||undefined;
    },'worker did not settle',20_000);
  }
}
export const bodies=async(f:F)=>(await f.db.pool.query('SELECT body FROM issue_comments ORDER BY body')).rows.map(r=>r.body);
export const ordered=async(f:F)=>(await f.db.pool.query<{id:string}>('SELECT b.remote_id AS id FROM peer_sync_bindings b ORDER BY b.id')).rows.map(r=>r.id);
// One background window; the clock is advanced instead of waiting 30 seconds (and the source cooldown, when there is one).
export async function windows(f:F,count:number) {
  for (let i=0;i<count;i++) {
    await f.db.pool.query('UPDATE peer_project_source_cooldowns SET retry_at=now()');
    await refill(f);
    await f.db.pool.query("UPDATE peer_project_recovery_pages SET retry_at=now() WHERE attempts>0");
    await f.db.pool.query("UPDATE peer_project_detail_retries SET retry_at=now() WHERE retry_at<'infinity'");
    await f.wake();
    await f.idle();
  }
}
export async function prepared(t:TestContext,source:DetailedSource,count:{comments?:number;attachments?:number;worklogs?:number},provider=yt.provider) {
  const base=source.issue;
  source.issue=n=>({...base(n),...count});
  const f=await passFixture(t,source,{...yt,provider,baseUrl:{...peerFixedSiteBases}[provider]??yt.baseUrl});
  await f.start();
  await f.idle();
  return f;
}

export async function recover(f:F) {
  await f.control('pause');
  await f.db.pool.query(await upgrade());
  f.source.ready=true;
  await f.control('resume');
}
