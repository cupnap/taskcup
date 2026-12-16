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
import {PeerSyncStore} from './sync-store';
import {Database,type Transaction} from '../../core';
import {IssueActivity,IssueAttachments,boundedEncryptedUploadStaging,type StagedUpload} from '../issues';
import {Worklogs} from '../worklog';
import {ProjectItemChanges,type ProjectReceipt} from './project-item-changes';
import {fingerprint} from './field-merge';
import type {ProjectDestination} from './project-batch';
import {SourceFailure,type ProjectSource,type SourceFileAudience,type SourceAttachmentBatch,type SourceProject,type SourceItem,type SourceRenderContext} from './project-source';

type Pass=ProjectDestination & {project:SourceProject};
type Commit=(apply:(tx:ProjectWrite,actor:Actor)=>Promise<void>)=>Promise<void>;
type Prepared={item:Extract<SourceItem,{kind:'attachment'}>;upload:StagedUpload;reference?:string};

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
    @Inject(ProjectItemChanges) private readonly changes:ProjectItemChanges,@Inject(PeerSyncStore) private readonly store:PeerSyncStore) {}

  async advance(pass:Pass,source:ProjectSource,context:SourceRenderContext,commit:Commit) {
    await resumeDetailRetries(this.db,pass.siteId);
    const {rows:[detail]}=await this.db.pool.query<Detail>(`SELECT d.binding_id AS binding,d.kind,d.cursor,d.reading_id AS reading,d.withdrawing,b.remote_id AS id,
      b.remote_key AS key,concat(p.key,'-',i.number) AS "localKey",b.issue_id AS "issueId" FROM peer_project_detail_pages d JOIN peer_sync_bindings b ON b.id=d.binding_id
      JOIN issues i ON i.id=b.issue_id JOIN projects p ON p.id=i.project_id WHERE d.site_id=$1 ORDER BY d.binding_id,d.kind LIMIT 1`,[pass.siteId]);
    if (!detail) return false;
    const staged:Prepared[]=[],problems:{id:string;reason:string;size?:number;warnings?:string[]}[]=[];
    let retry=false;
    try {
      context=await fileContext(this.db,detail,context);
      const target={...detail,key:detail.localKey,projectId:pass.projectId};
      const withdrawal=detail.withdrawing?await missingReceipts(this.db,detail,source,pass.project,context):null;
      const page=detail.withdrawing?{items:[],next:null}:await source.details(pass.project,detail,detail.kind,detail.cursor,context);
      let downloads=page.attachmentBatch;
      if (page.next!==null && page.next===detail.cursor) throw new SourceFailure('invalid-response');
      for (const error of page.problems??[]) problems.push({...error,id:JSON.stringify([detail.id,detail.kind,error.id])});
      const {rows:receipts}=await this.db.pool.query<ProjectReceipt>(`SELECT remote_id,local_id,project_version,project_hash FROM peer_sync_items
        WHERE binding_id=$1 AND kind=$2 AND remote_id=ANY($3)`,[detail.binding,detail.kind,page.items.map(i=>i.id)]);
      const known=new Map(receipts.map(r=>[r.remote_id,r]));
      const incoming:SourceItem[]=[],updates:{receipt:ProjectReceipt;item:SourceItem;id:string}[]=[];
      for (const record of page.items) {
        const item=lacksFileAudience(record,context)?{...record,restricted:true}:record;
        const id=JSON.stringify([detail.id,detail.kind,item.id]);
        if (item.kind!==detail.kind) {problems.push(rejectedRecord(item.id,new SourceFailure('invalid-response'),id));continue;}
        if ('body' in item && item.body.warnings.length) problems.push(...formattingProblems(id,item.body.warnings));
        if (item.restricted) problems.push({id,reason:'restricted-'+item.kind});
        const receipt=known.get(item.id);
        if (pass.direction==='both' && !item.restricted && !(item.kind==='attachment' && context.approvedFiles?.has(item.id))) continue;
        const alreadyHeld=item.kind==='attachment' && context.heldFiles?.has(item.id);
        if (receipt && !alreadyHeld && (item.restricted || receipt.project_hash!==itemFingerprint(item))) updates.push({id,item,receipt});
        if (receipt || item.restricted) continue;
        if (item.kind==='attachment') {
          const limit=await this.files.uploadLimit();
          if (item.size>limit) {problems.push({id,reason:'attachment-size',size:item.size});continue;}
          try {
            downloads??=await source.beginAttachments?.(pass.project,detail,context);
            staged.push(await this.stage(source,pass,detail,item,limit,context,downloads));
          }
          catch (error) {
            if (error instanceof SourceFailure && (error.reason==='authorization' || error.retryAfterMs!==undefined)) throw error;
            if (error instanceof SourceFailure && ['retry','restricted-attachment'].includes(error.reason)) retry=true;
            problems.push(error instanceof SourceFailure?{id,reason:error.reason}:rejectedRecord(item.id,error,id));
          }
        } else incoming.push(item);
      }
      const failed=new Set<StagedUpload>(),denied:string[]=[];
      const audiences=new Map<string,SourceFileAudience>(page.items.flatMap(item=>item.kind==='attachment' && !item.restricted &&
        (item.publicCommentIds?.length || item.issueBody)?[[item.id,item]]:[]));
      if (staged.length) await downloads?.verify((id,error)=>{
        const file=staged.find(f=>f.item.id===id);
        if (file) failed.add(file.upload);
        if (error.reason==='restricted-attachment') denied.push(id);
        retry=true;
        problems.push({id:JSON.stringify([detail.id,detail.kind,id]),reason:error.reason});
      },(id,audience)=>audiences.set(id,audience));
      await this.files.withStagedUploads(staged.filter(f=>!failed.has(f.upload)).map(f=>f.upload),batch=>commit(async (tx,actor)=>{
        const local=await tx.client.query(`SELECT FROM issues WHERE id=$1 AND project_id=$2 AND deleted_at IS NULL
          AND archived_at IS NULL AND security_level_id IS NULL FOR UPDATE`,[detail.issueId,pass.projectId]);
        const permitted=Boolean(local.rowCount) && await this.store.access.can(actor,'issue.view',{projectId:pass.projectId,issueId:detail.issueId},tx.client);
        let revised=0,more=false;
        if (permitted) {
          const reject=async(item:{id:string},error:unknown)=>{
            problems.push(rejectedRecord(item.id,error,JSON.stringify([detail.id,detail.kind,item.id])));
          };
          if (denied.length) await tx.client.query('UPDATE peer_project_attachment_access SET approved=false WHERE binding_id=$1 AND remote_id=ANY($2)',[detail.binding,denied]);
          const privateIds=page.items.flatMap(file=>file.kind==='attachment' && file.confirmedPrivate?[file.id]:[]);
          if (privateIds.length) await tx.client.query('DELETE FROM peer_project_attachment_access WHERE binding_id=$1 AND remote_id=ANY($2)',[detail.binding,privateIds]);
          for (const file of page.items) if (file.kind==='attachment' && file.restricted && !file.confirmedPrivate)
            await tx.client.query(`INSERT INTO peer_project_attachment_access(binding_id,remote_id,name) VALUES($1,$2,$3)
              ON CONFLICT(binding_id,remote_id) DO UPDATE SET name=excluded.name WHERE peer_project_attachment_access.name<>excluded.name`,
            [detail.binding,file.id,file.name]);
          await writeRecords(tx,updates,async group=>{
            let count=0;
            for (const update of group) {
              if (await this.changes.change(tx,actor,target,update.receipt,update.item)) count++;
              else problems.push({id:update.id,reason:'conflict'});
            }
            return count;
          },(update,error)=>reject(update.item,error)).then(count=>{revised+=count;});
          await writeRecords(tx,incoming,async group=>{
            for (const item of group) await this.save(tx,actor,pass,detail,item);
            return group.length;
          },reject).then(count=>{revised+=count;});
          await writeRecords(tx,staged.filter(f=>!failed.has(f.upload)),async group=>{
            await batch.add(tx,actor,detail.issueId,new Set(group.map(f=>batch.ids.get(f.upload)!)));
            for (const {item,upload,reference} of group) {
              const localId=batch.ids.get(upload)!;
              const author=item.author?pass.mapping.people[item.author.id]:undefined;
              await tx.client.query('UPDATE issue_attachments SET author_id=$2,created_at=$3,external_author=$4 WHERE id=$1',
                [localId,author??pass.externalAuthor,item.created,author?null:item.author?.name]);
              await this.receipt(tx,detail,item,localId,fingerprint([item.name,item.size]),reference);
            }
            return group.length;
          },async(f,error)=>{failed.add(f.upload);await reject(f.item,error);}).then(count=>{revised+=count;});
          await reconcileFileAudiences(tx,detail.binding,audiences);
          if (context.heldFiles?.size) await reviewHeldFiles(tx,detail.binding,page.items.flatMap(item=>
            item.kind==='attachment' && !item.confirmedPrivate && context.heldFiles!.has(item.id)?[item.id]:[]));
          await rememberCommentFiles(tx,detail.binding,page.items);
          if (page.items.length) await tx.client.query(`UPDATE peer_sync_items SET project_reading_id=$3
            WHERE binding_id=$1 AND kind=$2 AND remote_id=ANY($4) AND origin='remote'`,
          [detail.binding,detail.kind,detail.reading,page.items.map(item=>item.id)]);
          if (withdrawal) {
            more=withdrawal.more;
            for (const item of withdrawal.pending) if (withdrawal.missing.has(item.remote_id)) {
              if (await this.changes.withdraw(tx,actor,target,item,detail.kind)) revised++;
              problems.push({id:JSON.stringify([detail.id,detail.kind,item.remote_id]),reason:'unavailable'});
            }
            await tx.client.query(`UPDATE peer_sync_items SET project_reading_id=$3 WHERE binding_id=$1 AND kind=$2 AND remote_id=ANY($4)`,
            [detail.binding,detail.kind,detail.reading,withdrawal.pending.map(i=>i.remote_id)]);
          } else if (page.next===null) {
            more=Boolean((await tx.client.query(`SELECT FROM peer_sync_items WHERE binding_id=$1 AND kind=$2 AND origin='remote'
              AND project_reading_id IS DISTINCT FROM $3 LIMIT 1`,[detail.binding,detail.kind,detail.reading])).rowCount);
          }
        }
        if (permitted && staged.some(file=>file.reference && !failed.has(file.upload))) {
          await tx.client.query(`INSERT INTO peer_project_detail_pages(site_id,binding_id,kind)
            SELECT $1,$2,'comment' WHERE EXISTS(SELECT FROM peer_sync_items WHERE binding_id=$2 AND kind='comment') ON CONFLICT DO NOTHING`,
          [pass.siteId,detail.binding]);
          if (source.readIssue) await tx.client.query('INSERT INTO peer_project_documents(site_id,binding_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[pass.siteId,detail.binding]);
        }
        tx.recordChanges(revised);
        await reportProblems(tx,pass.siteId,(permitted?problems:[{id:detail.id,reason:'conflict'}])
          .map(problem=>({...problem,issueId:detail.id,issueKey:detail.key})));
        if (permitted && retry) await retryDetail(tx,pass.siteId,detail);
        await this.finish(tx,pass,detail,permitted?page.next:null,more);
      }),(upload,error)=>{
        failed.add(upload);
        const {item}=staged.find(f=>f.upload===upload)!;
        problems.push(rejectedRecord(item.id,error,JSON.stringify([detail.id,detail.kind,item.id])));
      });
    } catch (error) {
      if (!(error instanceof SourceFailure) || error.retryAfterMs!==undefined || !['unavailable','invalid-response','invalid-cursor','restricted-attachment','retry'].includes(error.reason)) throw error;
      const check=error.reason==='unavailable'?await readQueuedIssue(source,pass.project,detail,context):undefined;
      await commit(async tx=>{
        if (error.reason==='retry' || error.reason==='invalid-cursor') await retryDetail(tx,pass.siteId,detail);
        if (check && check.availability!=='available') {
          await reconcileProjectVisibility(tx,pass,[{...detail,availability:'unavailable'}]);
          await tx.client.query("UPDATE peer_sync_bindings SET state='remote-unavailable' WHERE id=$1",[detail.binding]);
        }
        await reportProblems(tx,pass.siteId,[{id:detail.id,reason:error.reason==='unavailable' && !check?'unconfirmed-absence':error.reason}]);
        await this.finish(tx,pass,detail,null);
      });
    } finally {await Promise.all(staged.map(file=>rm(file.upload.path,{force:true})));}
    return true;
  }

  private async finish(tx:Transaction,pass:Pass,detail:Detail,next:string|null,more=false) {
    if (more) await tx.client.query('UPDATE peer_project_detail_pages SET withdrawing=true WHERE binding_id=$1 AND kind=$2',[detail.binding,detail.kind]);
    else if (next===null) await tx.client.query('DELETE FROM peer_project_detail_pages WHERE binding_id=$1 AND kind=$2',[detail.binding,detail.kind]);
    else await tx.client.query('UPDATE peer_project_detail_pages SET cursor=$3 WHERE binding_id=$1 AND kind=$2',[detail.binding,detail.kind,next]);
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
