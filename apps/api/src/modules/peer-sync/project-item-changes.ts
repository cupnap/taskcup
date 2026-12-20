import {holdCommentFiles,holdOwnedFile} from './project-file-audience';
import {Inject,Injectable} from '@nestjs/common';
import type {Actor} from '@taskcup/shared';
import type {Transaction} from '../../core';
import {IssueActivity,IssueAttachments} from '../issues';
import {Worklogs} from '../worklog';
import {fingerprint} from './field-merge';
import type {SourceItem} from './project-source';

export type ProjectReceipt={local_id:string;remote_id:string;project_hash:string|null;project_version:string|null};
type Target={projectId:string;issueId:string;key:string;binding:string};

@Injectable()
export class ProjectItemChanges {
  constructor(@Inject(IssueActivity) private readonly comments:IssueActivity,@Inject(Worklogs) private readonly time:Worklogs,
    @Inject(IssueAttachments) private readonly files:IssueAttachments) {}

  async version(tx:Transaction,kind:SourceItem['kind'],issue:string,id:string) {
    if (kind==='attachment') {
      const file=await tx.client.query('SELECT FROM issue_attachments WHERE issue_id=$1 AND id=$2 FOR UPDATE',[issue,id]);
      return file.rowCount?'1':undefined;
    }
    const sql=kind==='comment'?`SELECT body_version::text AS version FROM issue_comments WHERE issue_id=$1 AND id=$2
      AND visibility_kind='public' FOR UPDATE`:`SELECT updated_at::text AS version FROM worklog_entries WHERE issue_id=$1 AND id=$2
      AND restriction IS NULL FOR UPDATE`;
    const {rows:[row]}=await tx.client.query<{version:string}>(sql,[issue,id]);
    return row?.version;
  }

  async withdraw(tx:Transaction,actor:Actor,target:Target,receipt:ProjectReceipt,kind:SourceItem['kind'],previous?:string,review=true) {
    const id=receipt.local_id,version=kind==='comment'?undefined:previous??await this.version(tx,kind,target.issueId,id);
    if (kind==='attachment' && version && await holdOwnedFile(tx,target.binding,receipt.remote_id,review)) return true;
    if (kind==='attachment' && !version && (await tx.client.query(
      'SELECT FROM issue_attachments WHERE id=$1 AND held_issue_id=$2',[id,target.issueId])).rowCount) return false;
    if (kind==='comment') await holdCommentFiles(tx,target.binding,[receipt.remote_id]);
    const removed=kind==='comment' && await this.comments.withdrawImportedComment(tx,actor,target.projectId,target.issueId,id);
    if (version) {
      if (kind==='worklog') await this.time.remove(actor,{id:target.issueId},id,{mode:'leave'});
      else await this.files.remove(actor,target.key,id);
    }
    await tx.client.query('DELETE FROM peer_sync_items WHERE binding_id=$1 AND kind=$2 AND local_id=$3',[target.binding,kind,id]);
    return removed || Boolean(version);
  }

  async change(tx:Transaction,actor:Actor,target:Target,receipt:ProjectReceipt,item:SourceItem) {
    if (item.restricted) return this.withdraw(tx,actor,target,receipt,item.kind,undefined,item.kind!=='attachment' || !item.confirmedPrivate);
    const id=receipt.local_id,version=await this.version(tx,item.kind,target.issueId,id);
    if (!version) return false;
    if (receipt.project_version!==version || item.kind==='attachment') return false;
    let hash:string;
    if (item.kind==='comment') {
      const updated=await this.comments.editComment(actor,target.key,id,{body:item.body.document??item.body.text,version:Number(version)});
      await tx.client.query("UPDATE issue_comments SET edited_at=$2 WHERE id=$1 AND visibility_kind='public'",[id,item.updated]);
      hash=fingerprint(updated.body);
    } else {
      const updated=await this.time.edit(actor,{id:target.issueId},id,{seconds:item.seconds,startedAt:item.started,
        adjustment:{mode:'leave'},...!item.noteHidden&&{comment:item.body.text}},item.noteHidden?{}:{document:item.body.document});
      await tx.client.query('UPDATE worklog_entries SET updated_at=$2 WHERE id=$1',[id,item.updated]);
      hash=fingerprint({seconds:updated.seconds,startedAt:updated.startedAt,comment:updated.comment});
    }
    await tx.client.query(`UPDATE peer_sync_items SET project_hash=$4,local_hash=$5,remote_hash=$5,project_version=$6
      WHERE binding_id=$1 AND kind=$2 AND local_id=$3`,[target.binding,item.kind,id,fingerprint(item),hash,
      await this.version(tx,item.kind,target.issueId,id)]);
    return true;
  }
}
