import type {ProjectWrite} from './project-events';
import {readQueuedIssue} from './project-issue-reading';
import {rejectedRecord,reportProblems} from './project-reports';
import {writeRecords} from './project-records';
import type {Actor,RichDocument} from '@taskcup/shared';
import {fingerprint} from './field-merge';
import {descriptionValue} from './writeback-description';
import {documentFiles} from './description-references';
import type {Issues} from '../issues';
import type {SourceText} from './project-source';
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
    else await writeRecords(tx,[issue],items=>batch.write(tx,actor,{...pass,refreshDocument:true},items),
      (_issue,error)=>reportProblems(tx,pass.siteId,[rejectedRecord(row.id,error)]));
    await tx.client.query('DELETE FROM peer_project_documents WHERE site_id=$1 AND binding_id=$2',[pass.siteId,row.binding]);
    await tx.client.query('UPDATE peer_project_passes SET ready_at=clock_timestamp(),lease=NULL,lease_until=NULL,failures=0 WHERE site_id=$1',[pass.siteId]);
  });
  return true;
}

// A protected title does not prevent rendering the unchanged source description. A local
// description, including an unacknowledged write, must never be replaced by its source copy.
export async function resolveProtectedDocument(tx:ProjectWrite,actor:Actor,issues:Issues,projectId:string,binding:string,description:SourceText) {
  type Stored={id:string;description:string;document:RichDocument|null;plain:boolean;version:number;local:string;remote:string};
  const read=async()=>(await tx.client.query<Stored>(`SELECT i.id,i.description,i.description_doc AS document,i.description_plain AS plain,
    i.description_version AS version,b.baseline#>>'{local,description}' AS local,b.baseline#>>'{remote,description}' AS remote
    FROM peer_sync_bindings b JOIN issues i ON i.id=b.issue_id WHERE b.id=$1
      AND NOT coalesce((b.baseline->'written')?'description' OR (b.baseline#>'{pending,fields}')?'description'
        OR (b.baseline->'held')?'description',false)`,[binding])).rows[0];
  const before=await read();
  if (!before || before.local!==fingerprint(descriptionValue(before)) || before.remote!==fingerprint(description.pairText??description.text)) return;
  await issues.update(actor,{id:before.id,projectId},{description:description.document??description.text,descriptionVersion:before.version},
    {omitDetails:true,lockPermissions:true});
  const after=await read();
  if (after) await tx.client.query(`UPDATE peer_sync_bindings SET baseline=jsonb_set(baseline,'{local,description}',to_jsonb($2::text))||jsonb_build_object('files',$3::jsonb)
    WHERE id=$1`,[binding,fingerprint(descriptionValue(after)),JSON.stringify(documentFiles(after.document))]);
  tx.recordChanges(1);
}
