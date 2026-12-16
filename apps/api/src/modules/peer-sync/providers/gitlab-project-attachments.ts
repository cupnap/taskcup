import {Readable} from 'node:stream';
import {SourceFailure,type SourceAttachmentBatch,type SourceIssueIdentity,type SourceProject} from '../project-source';
import {invalid} from './source-http';
import {uploadPath} from './gitlab-markdown';
import {attachmentInventory,type GitLabInventory} from './gitlab-project-details';
import type {GitLabSource} from './gitlab-project-issues';

function availableFile(inventory:GitLabInventory,id:string) {
  const file=inventory.files.get(id);
  if (!file) throw new SourceFailure('unavailable');
  if (file.restricted) throw new SourceFailure('restricted-attachment');
  return file;
}

export async function beginGitLabAttachments(source:GitLabSource,project:SourceProject,issue:SourceIssueIdentity) {
  return gitlabAttachmentBatch(source,project,issue,await attachmentInventory(source,project,issue));
}

// The secret is the reference that Markdown in this issue uses to embed the file.
export function gitlabAttachmentBatch(source:GitLabSource,project:SourceProject,issue:SourceIssueIdentity,initial:GitLabInventory):SourceAttachmentBatch {
  const completed=new Set<string>();
  return {
    async read(id,maxBytes,onReference) {
      const file=availableFile(initial,id);
      if (!Number.isSafeInteger(maxBytes) || file.size>maxBytes) throw invalid();
      const bytes=await source.client.stream(uploadPath(project.id,file),Math.max(1,file.size));
      onReference?.(file.secret);
      async function* verified(stream:Readable) {
        let size=0;
        for await (const chunk of stream) {
          size+=Buffer.byteLength(chunk as Buffer);
          if (size>file.size) throw new SourceFailure('retry');
          yield chunk as Buffer;
        }
        if (size!==file.size) throw new SourceFailure('retry');
        completed.add(id);
      }
      return Readable.from(verified(bytes),{objectMode:false});
    },
    async verify(reject,attest) {
      if (!completed.size) return;
      const current=await attachmentInventory(source,project,issue);
      for (const id of completed) try {
        const file=availableFile(current,id),original=initial.files.get(id)!;
        if (file.size!==original.size || file.filename!==original.filename || file.mediaType!==original.mediaType) throw new SourceFailure('retry');
        attest?.(id,{publicCommentIds:file.publicCommentIds,...file.issueBody&&{issueBody:true as const}});
      } catch (error) {
        if (!reject || !(error instanceof SourceFailure)) throw error;
        reject(id,error);
      }
    },
  };
}

export async function readGitLabAttachment(source:GitLabSource,project:SourceProject,issue:SourceIssueIdentity,id:string,maxBytes:number,
  onReference?:(reference:string)=>void) {
  const batch=await beginGitLabAttachments(source,project,issue);
  const bytes=await batch.read(id,maxBytes,onReference);
  async function* verified() {
    yield* bytes;
    await batch.verify();
  }
  return Readable.from(verified(),{objectMode:false});
}
