import type {ProjectWrite} from './project-events';
import {lacksFileAudience,reconcileFileAudiences,rememberCommentFiles,reviewHeldFiles} from './project-file-audience';
import {readQueuedIssue} from './project-issue-reading';
import {writeRecords} from './project-records';
import {reconcileProjectVisibility} from './project-visibility';
import {fileContext,missingReceipts,resumeDetailRetries,retryDetail,type Detail} from './project-detail-reading';
import {formattingProblems,rejectedRecord,reportProblems} from './project-reports';
import {Inject,Injectable} from '@nestjs/common';
import type {Actor} from '@taskcup/shared';
import {rm} from 'node:fs/promises';
import {DatabaseError} from 'pg';
import {PeerSyncStore} from './sync-store';
import {ApiError,Database,type Transaction} from '../../core';
import {IssueActivity,IssueAttachments,boundedEncryptedUploadStaging,type StagedUpload} from '../issues';
import {Worklogs} from '../worklog';
import {ProjectItemChanges,type ProjectReceipt} from './project-item-changes';
import {matchPeople} from './project-people';
import {ProjectWebLinks} from './project-web-links';
import {fingerprint} from './field-merge';
import {withinRecoveryBudget} from './project-recovery-budget';
import {detailKinds,dueRecovery,everyKind,recoverDetails,throttleRecovery,wakeRecovery} from './project-detail-queue';
import {deferFiles,openDetails,pauseStorage,refuseDetails,resumeStorage,settleRefusal,storageDown} from './project-detail-holds';
import {pairsManage,withheld} from './project-direction';
import type {ProjectDestination} from './project-batch';
import {interrupted} from './providers/record-budget';
import {SourceFailure,type ProjectSource,type SourceFileAudience,type SourceAttachmentBatch,type SourceProject,type SourceItem,type SourceRenderContext} from './project-source';

type Pass=ProjectDestination & {project:SourceProject};
// One turn has a minute: a long list tries its files in portions.
const portion=5;
// The deadline of the turn is as temporary as a refusal of the source.
const interruption=(error:unknown)=>error instanceof SourceFailure?error:
  error instanceof Error && error.name==='TimeoutError'?new SourceFailure('retry'):undefined;
// A downloaded file that Taskcup could not keep comes again, unless Taskcup or a rule of its database refuses the file itself.
const returnable=(error:unknown)=>!(error instanceof ApiError && error.getStatus()<500 || error instanceof DatabaseError && /^(22|23|P0)/.test(error.code??''));
const systemError=(error:unknown)=>error instanceof Error && 'code' in error && /^E[A-Z0-9]+$/.test(String(error.code));
type Turn={attempts:number;reread:boolean;recovering:boolean;blocked:boolean;landmark:string|null;tried:string[];unkept:boolean;
  paused:boolean;storageFailures:number};
type Reading=Detail & Turn;
type Page=Reading|Omit<Detail,'kind'> & Turn & {kind:'issue'};
const pageTable=(recovering:boolean)=>recovering?'peer_project_recovery_pages':'peer_project_detail_pages';
type Commit=(apply:(tx:ProjectWrite,actor:Actor)=>Promise<void>)=>Promise<void>;
type Problem={id:string;reason:string;size?:number;warnings?:string[];values?:string[]};
type Resume={cursor:string;problems:Problem[]};
type Withdrawal=Awaited<ReturnType<typeof missingReceipts>>;
type Prepared={item:Extract<SourceItem,{kind:'attachment'}>;upload:StagedUpload;reference?:string};

// Losses every reading of the details states anew.
const rereadReasons:Partial<Record<SourceItem['kind'],string[]>>={attachment:['link-attachment','secret-link','external-attachment'],worklog:['worklog-notes']};
async function forgetLosses(tx:Transaction,siteId:string,detail:Detail) {
  const reasons=detail.cursor===null && !detail.withdrawing?rereadReasons[detail.kind]:undefined;
  if (reasons) await tx.client.query('DELETE FROM peer_project_reports WHERE site_id=$1 AND remote_issue_id=$2 AND reason=ANY($3)',[siteId,detail.id,reasons]);
}

async function recordFileAccess(tx:Transaction,binding:string,items:SourceItem[],denied:string[]) {
  if (denied.length) await tx.client.query('UPDATE peer_project_attachment_access SET approved=false WHERE binding_id=$1 AND remote_id=ANY($2)',[binding,denied]);
  const privateIds=items.flatMap(file=>file.kind==='attachment' && file.confirmedPrivate?[file.id]:[]);
  if (privateIds.length) await tx.client.query('DELETE FROM peer_project_attachment_access WHERE binding_id=$1 AND remote_id=ANY($2)',[binding,privateIds]);
  for (const file of items) if (file.kind==='attachment' && file.restricted && !file.confirmedPrivate)
    await tx.client.query(`INSERT INTO peer_project_attachment_access(binding_id,remote_id,name) VALUES($1,$2,$3)
      ON CONFLICT(binding_id,remote_id) DO UPDATE SET name=excluded.name WHERE peer_project_attachment_access.name<>excluded.name`,
    [binding,file.id,file.name]);
}

function itemFingerprint(item:SourceItem) {
  if (item.kind!=='attachment') return fingerprint(item);
  const metadata={...item};
  delete metadata.publicCommentIds;
  delete metadata.issueBody;
  return fingerprint(metadata);
}

@Injectable()
export class ProjectDetails {
  constructor(@Inject(Database) private readonly db:Database,@Inject(IssueActivity) private readonly activity:IssueActivity,
    @Inject(Worklogs) private readonly worklogs:Worklogs,@Inject(IssueAttachments) private readonly files:IssueAttachments,
    @Inject(ProjectItemChanges) private readonly changes:ProjectItemChanges,@Inject(PeerSyncStore) private readonly store:PeerSyncStore,
    @Inject(ProjectWebLinks) private readonly webLinks:ProjectWebLinks) {}

  private async nextPage(pass:Pass,recovering:boolean) {
    if (!recovering) await resumeDetailRetries(this.db,pass.siteId);
    const {rows:[detail]}=await this.db.pool.query<Page>(`SELECT $2::boolean AS recovering,
      ${recovering?'d.attempts,d.landmark,d.tried':"0 AS attempts,NULL AS landmark,'{}'::text[] AS tried"},d.reread,${recovering?'false AS unkept':'d.unkept'},
      coalesce(w.storage_retry_at>statement_timestamp(),false) AS paused,w.storage_failures AS "storageFailures",(${withheld} OR b.state='remote-unavailable') AS blocked,
      d.binding_id AS binding,d.kind,d.cursor,d.reading_id AS reading,d.withdrawing,b.remote_id AS id,
      b.remote_key AS key,concat(p.key,'-',i.number) AS "localKey",b.issue_id AS "issueId" FROM ${pageTable(recovering)} d JOIN peer_sync_bindings b ON b.id=d.binding_id
      JOIN issues i ON i.id=b.issue_id JOIN projects p ON p.id=i.project_id JOIN peer_project_passes w ON w.site_id=d.site_id
      WHERE d.site_id=$1 ${recovering?`AND ${dueRecovery} ORDER BY d.retry_at,`:'ORDER BY'} d.binding_id,d.kind LIMIT 1`,[pass.siteId,recovering]);
    return detail;
  }

  async advance(pass:Pass,source:ProjectSource,context:SourceRenderContext,commit:Commit,recovering=false) {
    const detail=await this.nextPage(pass,recovering);
    if (!detail) return false;
    if (recovering && detail.blocked) {
      await commit(async tx=>{
        await reportProblems(tx,pass.siteId,[{id:detail.id,reason:'conflict'}]);
        await this.finish(tx,pass,detail,null,{blocked:true});
      });
      return true;
    }
    const read=()=>detail.kind==='issue'?this.readCounts(pass,source,context,commit,detail):this.readPage(pass,source,context,commit,detail);
    if (recovering) return withinRecoveryBudget(this.db,pass.recovery!,read);
    await read();
    return true;
  }

  private async readCounts(pass:Pass,source:ProjectSource,context:SourceRenderContext,commit:Commit,detail:Page) {
    try {
      const issue=await readQueuedIssue(source,pass.project,detail,context);
      if (issue?.availability!=='available') throw new SourceFailure(issue?'unavailable':'retry');
      await commit(async tx=>{
        await recoverDetails(tx,pass.siteId,[{binding:detail.binding,kinds:detailKinds(issue)}],everyKind);
        await this.finish(tx,pass,detail,null,{});
      });
    } catch (error) {
      await this.failedPage(pass,source,context,commit,detail,error);
    }
  }

  private async readPage(pass:Pass,source:ProjectSource,context:SourceRenderContext,commit:Commit,detail:Reading) {
    const {recovering}=detail;
    const staged:Prepared[]=[],problems:Problem[]=[];
    const tried=new Set(detail.tried);
    let retry=false,partial=false,unkept=false,down=false,turn=0,checked=0,stopped:SourceFailure|undefined,resume:Resume|undefined;
    try {
      context=await fileContext(this.db,detail,context);
      const target={...detail,key:detail.localKey,projectId:pass.projectId};
      const withdrawal=detail.withdrawing?await missingReceipts(this.db,detail,source,pass.project,context):null;
      const page=detail.withdrawing?{items:[],next:null}:await source.details(pass.project,detail,detail.kind,detail.cursor,context);
      let downloads=page.attachmentBatch;
      const looped=page.next!==null && [detail.cursor,detail.landmark].includes(page.next);
      if (looped && !recovering) throw new SourceFailure('invalid-response');
      for (const error of page.problems??[]) problems.push({...error,id:JSON.stringify([detail.id,detail.kind,error.id])});
      if (page.resume!==undefined && page.resume!==detail.cursor) resume={cursor:page.resume,problems:[...problems]};
      const {rows:receipts}=await this.db.pool.query<ProjectReceipt>(`SELECT remote_id,local_id,project_version,project_hash FROM peer_sync_items
        WHERE binding_id=$1 AND kind=$2 AND remote_id=ANY($3)`,[detail.binding,detail.kind,page.items.map(i=>i.id)]);
      const known=new Map(receipts.map(r=>[r.remote_id,r]));
      const failed=new Set<StagedUpload>(),denied:string[]=[];
      const audiences=new Map<string,SourceFileAudience>(page.items.flatMap(item=>item.kind==='attachment' && !item.restricted &&
        (item.publicCommentIds?.length || item.issueBody)?[[item.id,item]]:[]));
      const verify=async()=>{
        await downloads?.verify((id,error)=>{
          const file=staged.find(f=>f.item.id===id);
          if (file) failed.add(file.upload);
          if (error.reason==='restricted-attachment') denied.push(id);
          retry=true;
          problems.push({id:JSON.stringify([detail.id,detail.kind,id]),reason:error.reason});
        },(id,audience)=>audiences.set(id,audience));
        checked=staged.length;
      };
      const incoming:SourceItem[]=[],updates:{receipt:ProjectReceipt;item:SourceItem;id:string}[]=[];
      for (const record of page.items) {
        const item=lacksFileAudience(record,context)?{...record,restricted:true}:record;
        const id=JSON.stringify([detail.id,detail.kind,item.id]);
        if (item.kind!==detail.kind) {problems.push(rejectedRecord(item.id,new SourceFailure('invalid-response'),id));continue;}
        if ('body' in item && item.body.warnings.length) problems.push(...formattingProblems(id,item.body.warnings));
        if (item.restricted) problems.push({id,reason:'restricted-'+item.kind});
        const receipt=known.get(item.id);
        if (pairsManage(pass) && !item.restricted && !(item.kind==='attachment' && context.approvedFiles?.has(item.id))) continue;
        const alreadyHeld=item.kind==='attachment' && context.heldFiles?.has(item.id);
        if (receipt && !alreadyHeld && (item.restricted || receipt.project_hash!==itemFingerprint(item))) updates.push({id,item,receipt});
        if (receipt || item.restricted) continue;
        if (item.kind==='attachment') {
          const limit=await this.files.uploadLimit();
          if (item.size>limit) {problems.push({id,reason:'attachment-size',size:item.size});continue;}
          if (tried.has(item.id)) continue;
          if (detail.paused || down) {unkept=true;continue;}
          if (recovering && turn++>=portion) {partial=true;break;}
          try {
            downloads??=await source.beginAttachments?.(pass.project,detail,context);
            staged.push(await this.stage(source,pass,detail,item,limit,context,downloads));
            // Once interrupted, confirm each file at once so that the next pause keeps it.
            if (detail.attempts) await verify();
          }
          catch (error) {
            const failure=recovering || error instanceof SourceFailure?interruption(error):undefined;
            if (failure && (failure!==error || failure.reason==='authorization' || failure.retryAfterMs!==undefined)) {
              if (!recovering) throw error;
              stopped=failure;
            }
            unkept||=systemError(error);
            down||=storageDown(error);
            if (recovering || failure && ['retry','restricted-attachment'].includes(failure.reason)) retry=true;
            tried.add(item.id);
            problems.push(failure?{id,reason:failure.reason}:rejectedRecord(item.id,error,id));
            if (stopped) break;
          }
        } else incoming.push(item);
      }
      if (!stopped && staged.length>checked) await verify();
      // A pause arrived before the source confirmed these files. They are read again.
      const judged=stopped && downloads?staged.slice(0,checked):staged;
      for (const file of staged.slice(judged.length)) failed.add(file.upload);
      const reject=(item:{id:string},error:unknown,again=false)=>{
        const problem=rejectedRecord(item.id,error,JSON.stringify([detail.id,detail.kind,item.id]));
        problems.push(again?{...problem,reason:'retry'}:problem);
        unkept||=again;
        down||=storageDown(error);
      };
      if (looped && !stopped && !partial) {
        stopped=new SourceFailure('invalid-cursor');
        problems.push({id:detail.id,reason:'invalid-cursor'});
      }
      await this.files.withStagedUploads(staged.filter(f=>!failed.has(f.upload)).map(f=>f.upload),batch=>commit(async (tx,actor)=>{
        const local=await tx.client.query(`SELECT FROM issues WHERE id=$1 AND project_id=$2 AND deleted_at IS NULL
          AND archived_at IS NULL AND security_level_id IS NULL FOR UPDATE`,[detail.issueId,pass.projectId]);
        const permitted=Boolean(local.rowCount) && await this.store.access.can(actor,'issue.view',{projectId:pass.projectId,issueId:detail.issueId},tx.client);
        let revised=0,more=false;
        if (permitted) {
          await forgetLosses(tx,pass.siteId,detail);
          await matchPeople(tx,this.store.access,actor,pass,page.items.map(item=>item.author));
          await recordFileAccess(tx,detail.binding,page.items,denied);
          await writeRecords(tx,updates,async group=>{
            let count=0;
            for (const update of group) {
              if (await this.changes.change(tx,actor,target,update.receipt,update.item)) count++;
              else problems.push({id:update.id,reason:'conflict'});
            }
            return count;
          },async(update,error)=>reject(update.item,error)).then(count=>{revised+=count;});
          await writeRecords(tx,incoming,async group=>{
            for (const item of group) await this.save(tx,actor,pass,detail,item);
            return group.length;
          },async(item,error)=>reject(item,error)).then(count=>{revised+=count;});
          const saved=await writeRecords(tx,staged.filter(f=>!failed.has(f.upload)),async group=>{
            await batch.add(tx,actor,detail.issueId,new Set(group.map(f=>batch.ids.get(f.upload)!)));
            for (const file of group) await this.saveFile(tx,pass,detail,file,batch.ids.get(file.upload)!);
            return group.length;
          },async(f,error)=>{failed.add(f.upload);reject(f.item,error,returnable(error));});
          revised+=saved;
          // A disk that took another file of the page is only too small for this one.
          if (saved && detail.storageFailures) await resumeStorage(tx,pass.siteId);
          else if (down && !saved) await pauseStorage(tx,pass.siteId);
          const links=await this.webLinks.write(tx,actor,pass.siteId,detail,page);
          revised+=links.changed;
          problems.push(...links.problems);
          await reconcileFileAudiences(tx,detail.binding,audiences);
          if (context.heldFiles?.size) await reviewHeldFiles(tx,detail.binding,page.items.flatMap(item=>
            item.kind==='attachment' && !item.confirmedPrivate && context.heldFiles!.has(item.id)?[item.id]:[]));
          await rememberCommentFiles(tx,detail.binding,page.items);
          if (page.items.length) await tx.client.query(`UPDATE peer_sync_items SET project_reading_id=$3
            WHERE binding_id=$1 AND kind=$2 AND remote_id=ANY($4) AND origin='remote'`,
          [detail.binding,detail.kind,detail.reading,page.items.map(item=>item.id)]);
          if (withdrawal) {
            more=withdrawal.more;
            revised+=await this.withdrawMissing(tx,actor,target,withdrawal,problems);
          } else if (page.next===null) {
            more=Boolean((await tx.client.query(`SELECT FROM peer_sync_items WHERE binding_id=$1 AND kind=$2 AND origin='remote'
              AND project_reading_id IS DISTINCT FROM $3 LIMIT 1`,[detail.binding,detail.kind,detail.reading])).rowCount);
          }
        }
        if (permitted && staged.some(file=>file.reference && !failed.has(file.upload))) await this.refreshReferences(tx,pass,detail,source);
        tx.recordChanges(revised);
        await this.report(tx,pass,detail,page.items,permitted?problems:[{id:detail.id,reason:'conflict'}]);
        if (stopped || partial) await this.remember(tx,detail,[...tried,...judged.filter(f=>failed.has(f.upload)).map(f=>f.item.id)],retry || unkept,
          stopped && interrupted(stopped)?resume?.cursor:undefined);
        if (permitted && stopped) return this.postpone(tx,pass,detail,stopped);
        if (permitted && partial) return this.release(tx,pass);
        await this.finish(tx,pass,detail,permitted?withdrawal?.next??page.next:null,
          {more,blocked:!permitted,retry:permitted && (retry || Boolean(withdrawal?.postponed)),unkept:permitted && unkept});
      }),(upload,error)=>{
        failed.add(upload);
        reject(staged.find(f=>f.upload===upload)!.item,error,returnable(error));
      });
    } catch (error) {
      if (resume && !recovering && interrupted(error)) {
        await this.continueFrom(pass,detail,resume,commit);
        throw error;
      }
      await this.failedPage(pass,source,context,commit,detail,error);
    } finally {await Promise.all(staged.map(file=>rm(file.upload.path,{force:true})));}
  }

  private async withdrawMissing(tx:Transaction,actor:Actor,target:Detail & {projectId:string},{pending,missing}:Withdrawal,problems:Problem[]) {
    let removed=0;
    for (const item of pending) if (missing.has(item.remote_id)) {
      if (await this.changes.withdraw(tx,actor,target,item,target.kind)) removed++;
      problems.push({id:JSON.stringify([target.id,target.kind,item.remote_id]),reason:'unavailable'});
    }
    await tx.client.query(`UPDATE peer_sync_items SET project_reading_id=$3 WHERE binding_id=$1 AND kind=$2 AND remote_id=ANY($4)`,
      [target.binding,target.kind,target.reading,pending.map(i=>i.remote_id)]);
    return removed;
  }

  private continueFrom(pass:Pass,detail:Reading,{cursor,problems}:Resume,commit:Commit) {
    return commit(async tx=>{
      await forgetLosses(tx,pass.siteId,detail);
      await reportProblems(tx,pass.siteId,problems.map(problem=>({...problem,issueId:detail.id,issueKey:detail.key})));
      await tx.client.query('UPDATE peer_project_detail_pages SET cursor=$3 WHERE binding_id=$1 AND kind=$2',[detail.binding,detail.kind,cursor]);
    });
  }

  private async refreshReferences(tx:Transaction,pass:Pass,detail:Page,source:ProjectSource) {
    await tx.client.query(`INSERT INTO peer_project_detail_pages(site_id,binding_id,kind)
      SELECT $1,$2,'comment' WHERE EXISTS(SELECT FROM peer_sync_items WHERE binding_id=$2 AND kind='comment') ON CONFLICT DO NOTHING`,
    [pass.siteId,detail.binding]);
    if (source.readIssue) await tx.client.query('INSERT INTO peer_project_documents(site_id,binding_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[pass.siteId,detail.binding]);
  }

  // This page answered: what earlier attempts reported about it is settled, and the problems left follow. Without
  // recovery nobody asks again for a page that failed, so only the files that were to come again are settled.
  private async report(tx:Transaction,pass:Pass,detail:Reading,items:SourceItem[],problems:Problem[]) {
    if (pass.recovery) await openDetails(tx,pass.siteId,detail.kind);
    await tx.client.query(`DELETE FROM peer_project_reports WHERE site_id=$1 AND remote_id=ANY($2) AND reason=ANY($3)`,
    [pass.siteId,[...pass.recovery?[detail.id]:[],...items.filter(item=>!detail.tried.includes(item.id)).map(item=>JSON.stringify([detail.id,detail.kind,item.id]))],
    pass.recovery?['retry','authorization','invalid-cursor','invalid-response']:['retry']]);
    await reportProblems(tx,pass.siteId,problems.map(problem=>({...problem,issueId:detail.id,issueKey:detail.key})));
  }

  // Saved files have receipts, and the others a trace. The same page continues with the next portion, or
  // from the place where the source said to go on after a refusal.
  private async remember(tx:Transaction,detail:Page,tried:string[],retry:boolean,resume?:string) {
    await tx.client.query('UPDATE peer_project_recovery_pages SET tried=$3,reread=reread OR $4,cursor=coalesce($5,cursor) WHERE binding_id=$1 AND kind=$2',
      [detail.binding,detail.kind,tried,retry,resume]);
  }

  private async failedPage(pass:Pass,source:ProjectSource,context:SourceRenderContext,commit:Commit,detail:Page,error:unknown) {
    let failure=detail.recovering || error instanceof SourceFailure?interruption(error):undefined;
    if (!failure || !detail.recovering && (failure.retryAfterMs!==undefined ||
      !['unavailable','invalid-response','invalid-cursor','restricted-attachment','retry'].includes(failure.reason))) throw error;
    const check=failure.reason==='unavailable'?await readQueuedIssue(source,pass.project,detail,context).catch((cause:unknown)=>{
      failure=detail.recovering?interruption(cause):undefined;
      if (!failure) throw cause;
      return undefined;
    }):undefined;
    const {reason}=failure,{kind}=detail;
    const hidden=check && check.availability!=='available';
    await commit(async tx=>{
      if (check && !hidden && pass.recovery && kind!=='issue') {
        if (detail.recovering) await this.release(tx,pass);
        else await this.finish(tx,pass,detail,null,{});
        await refuseDetails(tx,pass.siteId,{binding:detail.binding,kind});
        return;
      }
      if (hidden) {
        await reconcileProjectVisibility(tx,pass,[{...detail,availability:'unavailable'}]);
        await tx.client.query("UPDATE peer_sync_bindings SET state='remote-unavailable' WHERE id=$1",[detail.binding]);
      }
      await reportProblems(tx,pass.siteId,[{id:detail.id,reason:reason==='unavailable' && !check?'unconfirmed-absence':reason}]);
      if (detail.recovering && !hidden) await this.postpone(tx,pass,detail,failure);
      else await this.finish(tx,pass,detail,null,{retry:reason==='retry' || reason==='invalid-cursor'});
    });
  }

  // A failed recovery page always stays: the same cursor is read again ever less often, from half a minute to
  // about four hours. Without a failure the whole reading repeats for the files it could not bring.
  private async postpone(tx:Transaction,pass:Pass,detail:Page,failure?:SourceFailure) {
    const wait=failure?.retryAfterMs;
    await tx.client.query(`UPDATE peer_project_recovery_pages SET attempts=least(attempts+1,9),
      retry_at=clock_timestamp()+$3*interval '1 millisecond',
      cursor=CASE WHEN $4 THEN NULL ELSE cursor END,reading_id=CASE WHEN $4 THEN gen_random_uuid() ELSE reading_id END,
      withdrawing=withdrawing AND NOT $4,reread=reread AND NOT $4,tried=CASE WHEN $4 THEN '{}' ELSE tried END,
      passed=CASE WHEN $4 THEN 0 ELSE passed END,landmark=CASE WHEN NOT $4 THEN landmark END WHERE binding_id=$1 AND kind=$2`,
    [detail.binding,detail.kind,(wait??0)+30_000*2**detail.attempts,!failure || failure.reason==='invalid-cursor']);
    if (wait!==undefined) await throttleRecovery(tx,pass.siteId,Math.max(1000,wait));
    else await this.release(tx,pass);
  }

  private async finish(tx:Transaction,pass:Pass,detail:Page,next:string|null,
    {more=false,blocked=false,retry=false,unkept=false}:{more?:boolean;blocked?:boolean;retry?:boolean;unkept?:boolean}) {
    const {recovering,kind}=detail,key=[detail.binding,kind],last=next===null,lost=unkept || detail.unkept;
    if (recovering?blocked:retry) await retryDetail(tx,pass.siteId,detail,blocked);
    if (recovering && last && !more && !blocked && (retry || unkept || detail.reread)) return this.postpone(tx,pass,detail);
    if (!recovering && detail.reread && last) await tx.client.query(`UPDATE peer_project_detail_pages SET
      reading_id=gen_random_uuid(),cursor=NULL,withdrawing=false,reread=false,unkept=false WHERE binding_id=$1 AND kind=$2`,key);
    else if (more || !last) await tx.client.query(`UPDATE ${pageTable(recovering)} SET cursor=$3,withdrawing=$4,
      ${recovering?"reread=reread OR $5,tried='{}',passed=passed+1,landmark=CASE WHEN passed&(passed+1)=0 THEN $3 ELSE landmark END":'unkept=$5'}
      WHERE binding_id=$1 AND kind=$2`,[...key,next,more,recovering?retry || unkept:lost]);
    else {
      if (!recovering) await tx.client.query('DELETE FROM peer_project_detail_pages WHERE binding_id=$1 AND kind=$2',key);
      if (lost && !blocked && kind!=='issue') await deferFiles(tx,pass.siteId,{binding:detail.binding,kind},Boolean(pass.recovery),!detail.paused);
      else if (recovering || pass.recovery && !blocked) {
        const {rows:[waited]}=await tx.client.query<{refused:boolean}>('DELETE FROM peer_project_recovery_pages WHERE binding_id=$1 AND kind=$2 RETURNING refused',key);
        if (waited?.refused && kind!=='issue') await settleRefusal(tx,pass.siteId,kind);
      }
      if (recovering && detail.attempts && !blocked) await wakeRecovery(tx.client,pass.recovery!.source);
    }
    await this.release(tx,pass);
  }

  private async release(tx:Transaction,pass:Pass) {
    await tx.client.query('UPDATE peer_project_passes SET ready_at=clock_timestamp(),lease=NULL,lease_until=NULL,failures=0 WHERE site_id=$1',[pass.siteId]);
  }

  private async stage(source:ProjectSource,pass:Pass,detail:Detail,item:Extract<SourceItem,{kind:'attachment'}>,limit:number,context:SourceRenderContext,batch?:SourceAttachmentBatch) {
    let reference:string|undefined;
    const receive=(value:string)=>{reference=value;};
    const stream=batch?await batch.read(item.id,limit,receive):await source.attachment(pass.project,detail,item.id,limit,receive,context);
    const staged=await new Promise<Omit<StagedUpload,'originalname'>>((resolve,reject)=>{
      boundedEncryptedUploadStaging(limit)._handleFile(null,{stream},(error,result)=>error?reject(error):resolve(result!));
    });
    if (staged.size!==item.size) {
      await rm(staged.path,{force:true});
      throw new SourceFailure('retry');
    }
    return {item,upload:{...staged,originalname:item.name},reference};
  }

  private async saveFile(tx:Transaction,pass:Pass,detail:Reading,{item,reference}:Prepared,localId:string) {
    const author=item.author?pass.mapping.people[item.author.id]:undefined;
    await tx.client.query('UPDATE issue_attachments SET author_id=$2,created_at=$3,external_author=$4 WHERE id=$1',
      [localId,author??pass.externalAuthor,item.created,author?null:item.author?.name]);
    await this.receipt(tx,detail,item,localId,fingerprint([item.name,item.size]),reference);
  }

  private async save(tx:Transaction,actor:Actor,pass:Pass,detail:Detail,item:SourceItem) {
    const userId=item.author?pass.mapping.people[item.author.id]:undefined;
    const author=item.author?{name:item.author.name,...userId&&{userId}}:undefined;
    if (item.kind==='comment') {
      const saved=await this.activity.addCommentToIssue(tx,actor,{projectId:pass.projectId,issueId:detail.issueId},
        item.body.document??item.body.text,undefined,undefined,{author,imported:{authorId:userId??pass.externalAuthor,
          empty:Boolean(item.body.document && !item.body.text.trim())}},{createdAt:item.created});
      await this.receipt(tx,detail,item,saved.id,fingerprint(saved.body));
    } else if (item.kind==='worklog') {
      const saved=await this.worklogs.add(actor,{id:detail.issueId},{seconds:item.seconds,startedAt:item.started,comment:item.body.text,
        visibility:null,adjustment:{mode:'leave'}},{document:item.body.document},{transaction:tx,author});
      await tx.client.query('UPDATE worklog_entries SET author_id=$2,created_at=$3,updated_at=$4 WHERE id=$1',
        [saved.id,userId??pass.externalAuthor,item.created,item.updated]);
      await this.receipt(tx,detail,item,saved.id,fingerprint({seconds:item.seconds,startedAt:saved.startedAt,comment:saved.comment}));
    }
  }

  private async receipt(tx:Transaction,detail:Detail,item:SourceItem,localId:string,hash:string,reference?:string) {
    return tx.client.query(`INSERT INTO peer_sync_items(binding_id,kind,origin,local_id,remote_id,local_hash,remote_hash,project_hash,project_version,document_reference)
      VALUES($1,$2,'remote',$3,$4,$5,$5,$6,$7,$8)`,[detail.binding,item.kind,localId,item.id,hash,itemFingerprint(item),await this.changes.version(tx,item.kind,detail.issueId,localId),reference]);
  }
}
