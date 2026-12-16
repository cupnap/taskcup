import {Readable} from 'node:stream';
import {SourceFailure,type SourceAttachmentBatch,type SourceIssueIdentity,type SourceItem,type SourceProject} from '../project-source';
import {checkStatus} from './source-http';
import {attachmentInventory} from './redmine-details';
import {invalid,type RedmineTransport} from './redmine-http';

type Files=Map<string,Extract<SourceItem,{kind:'attachment'}>>;

function availableFile(files:Files,id:string) {
  const file=files.get(id);
  if (!file) throw new SourceFailure('unavailable');
  if (file.restricted) throw new SourceFailure('restricted-attachment');
  return file;
}

// The download route is built from the connected site rather than the returned content_url,
// so the API key is never sent to another origin.
export function redmineAttachmentBatch(transport:RedmineTransport,project:SourceProject,issue:SourceIssueIdentity,initial:Files):SourceAttachmentBatch {
  const completed=new Set<string>();
  return {
    async read(id,maxBytes,onReference) {
      const file=availableFile(initial,id);
      if (!Number.isSafeInteger(maxBytes) || file.size>maxBytes) throw invalid();
      const reply=await transport.download('/attachments/download/'+id,Math.max(1,file.size));
      checkStatus(reply);
      const bytes=reply.stream;
      if (!bytes) throw invalid();
      // Textile and Markdown embed an attached file by its name.
      onReference?.(file.name);
      async function* verified(stream:Readable) {
        let size=0;
        for await (const chunk of stream) {
          size+=Buffer.byteLength(chunk as Buffer);
          if (size>file.size) throw invalid();
          yield chunk as Buffer;
        }
        if (size!==file.size) throw new SourceFailure('retry');
        completed.add(id);
      }
      return Readable.from(verified(bytes),{objectMode:false});
    },
    async verify(reject) {
      if (!completed.size) return;
      const {files}=await attachmentInventory(transport,project,issue);
      for (const id of completed) try {
        const current=availableFile(files,id),original=initial.get(id)!;
        if (current.size!==original.size || current.name!==original.name || current.mediaType!==original.mediaType || current.created!==original.created)
          throw new SourceFailure('retry');
      } catch (error) {
        if (!reject || !(error instanceof SourceFailure)) throw error;
        reject(id,error);
      }
    },
  };
}

export async function beginRedmineAttachments(transport:RedmineTransport,project:SourceProject,issue:SourceIssueIdentity) {
  return redmineAttachmentBatch(transport,project,issue,(await attachmentInventory(transport,project,issue)).files);
}

export async function readRedmineAttachment(transport:RedmineTransport,project:SourceProject,issue:SourceIssueIdentity,id:string,maxBytes:number,
  onReference?:(reference:string)=>void) {
  const batch=await beginRedmineAttachments(transport,project,issue);
  const bytes=await batch.read(id,maxBytes,onReference);
  async function* verified() {
    yield* bytes;
    await batch.verify();
  }
  return Readable.from(verified(),{objectMode:false});
}
