import type {ProjectWrite} from './project-events';
import {readQueuedIssue} from './project-issue-reading';
import {rejectedRecord,reportProblems} from './project-reports';
import {writeRecords} from './project-records';
import type {Actor} from '@taskcup/shared';
import type {Database} from '../../core';
import type {ProjectBatch,ProjectDestination} from './project-batch';
import {SourceFailure,type ProjectSource,type SourceAttachmentReference,type SourceProject,type SourceRenderContext} from './project-source';

export function attachmentReferences(db:Database,site:string) {
  return async (issues:string[])=>{
    const {rows}=await db.pool.query<SourceAttachmentReference & {issue:string}>(`SELECT b.remote_id AS issue,r.remote_id AS file,
      r.document_reference AS reference,r.local_id AS "localId" FROM peer_sync_bindings b
      JOIN peer_sync_items r ON r.binding_id=b.id AND r.kind='attachment' AND r.document_reference IS NOT NULL
      JOIN issue_attachments a ON a.id=r.local_id AND a.issue_id=b.issue_id WHERE b.site_id=$1 AND b.remote_id=ANY($2)`,[site,issues]);
    const result=new Map<string,SourceAttachmentReference[]>();
    for (const {issue,...ref} of rows) {
      const files=result.get(issue);
      if (files) files.push(ref);
      else result.set(issue,[ref]);
    }
    return result;
  };
}

export async function refreshProjectDocument(db:Database,batch:ProjectBatch,pass:ProjectDestination & {project:SourceProject},source:ProjectSource,
  context:SourceRenderContext,commit:(apply:(tx:ProjectWrite,actor:Actor)=>Promise<void>)=>Promise<void>) {
  if (!source.readIssue) return false;
  const {rows:[row]}=await db.pool.query<{binding:string;id:string;key:string}>(`SELECT b.id AS binding,b.remote_id AS id,b.remote_key AS key
    FROM peer_project_documents d JOIN peer_sync_bindings b ON b.id=d.binding_id
    WHERE d.site_id=$1 ORDER BY d.binding_id LIMIT 1`,[pass.siteId]);
  if (!row) return false;
  const issue=await readQueuedIssue(source,pass.project,row,context);
  await commit(async (tx,actor)=>{
    if (!issue) await reportProblems(tx,pass.siteId,[rejectedRecord(row.id,new SourceFailure('invalid-response'))]);
    else await writeRecords(tx,[issue],items=>batch.write(tx,actor,pass,items),
      (_issue,error)=>reportProblems(tx,pass.siteId,[rejectedRecord(row.id,error)]));
    await tx.client.query('DELETE FROM peer_project_documents WHERE site_id=$1 AND binding_id=$2',[pass.siteId,row.binding]);
    await tx.client.query('UPDATE peer_project_passes SET ready_at=clock_timestamp(),lease=NULL,lease_until=NULL,failures=0 WHERE site_id=$1',[pass.siteId]);
  });
  return true;
}
