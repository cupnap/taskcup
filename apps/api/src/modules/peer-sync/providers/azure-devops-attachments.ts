import {Readable} from 'node:stream';
import {SourceFailure,type SourceIssueIdentity,type SourceProject} from '../project-source';
import type {AzureDevOpsClient} from './azure-devops-http';
import {visibleWorkItem} from './azure-devops-details';
import {workItemFiles} from './azure-devops-records';
import {invalid} from './source-http';

async function currentFile(client:AzureDevOpsClient,project:SourceProject,issue:SourceIssueIdentity,id:string) {
  const file=workItemFiles(await visibleWorkItem(client,project,issue)).files.get(id);
  if (!file) throw new SourceFailure('unavailable');
  return file;
}

// The relation's resourceSize is authoritative. The file must still be attached when the download ends.
export async function readAzureAttachment(client:AzureDevOpsClient,project:SourceProject,issue:SourceIssueIdentity,id:string,
  maxBytes:number,onReference?:(reference:string)=>void) {
  const file=await currentFile(client,project,issue,id);
  if (!Number.isSafeInteger(maxBytes) || file.size>maxBytes) throw invalid();
  const url=client.url(project.id,'wit/attachments/'+encodeURIComponent(id),{fileName:file.name,download:'true'});
  const bytes=await client.download(url,Math.max(1,file.size));
  onReference?.(id);
  async function* verified(stream:Readable) {
    let size=0;
    for await (const chunk of stream) {
      size+=Buffer.byteLength(chunk as Buffer);
      if (size>file.size) throw invalid();
      yield chunk as Buffer;
    }
    if (size!==file.size) throw new SourceFailure('retry');
    const current=await currentFile(client,project,issue,id);
    if (current.size!==file.size || current.name!==file.name) throw new SourceFailure('retry');
  }
  return Readable.from(verified(bytes),{objectMode:false});
}
