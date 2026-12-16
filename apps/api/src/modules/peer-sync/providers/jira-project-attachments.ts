import {Readable} from 'node:stream';
import {SourceFailure,type SourceAttachmentBatch,type SourceIssueIdentity,type SourceProject,type SourceRenderContext} from '../project-source';
import type {PeerTransport} from '../remote-transport';
import {attachmentInventory} from './jira-project-details';
import {checkStatus,identifier,invalid,read} from './source-http';

function mediaReference(location:string|undefined) {
  if (!location) return;
  let url:URL;
  try {url=new URL(location);} catch {return;}
  if (url.origin!=='https://api.media.atlassian.com' || url.username || url.password) return;
  return /^\/file\/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\/binary$/iu.exec(url.pathname)?.[1]?.toLowerCase();
}

type Inventory=Awaited<ReturnType<typeof attachmentInventory>>;
function availableFile(inventory:Inventory,id:string) {
  const file=inventory.get(id);
  if (!file) throw new SourceFailure('unavailable');
  if (file.restricted) throw new SourceFailure('restricted-attachment');
  return file;
}

export async function beginJiraAttachments(transport:PeerTransport,project:SourceProject,issue:SourceIssueIdentity,
  context?:SourceRenderContext):Promise<SourceAttachmentBatch> {
  const inventory=await attachmentInventory(transport,project,issue,context);
  return jiraAttachmentBatch(transport,project,issue,inventory,context);
}

export function jiraAttachmentBatch(transport:PeerTransport,project:SourceProject,issue:SourceIssueIdentity,
  initial:Inventory,context?:SourceRenderContext):SourceAttachmentBatch {
  const completed=new Set<string>(),references=new Map<string,string>();
  return {
    async read(id,maxBytes,onReference) {
      read(identifier,id);
      const file=availableFile(initial,id);
      if (!Number.isSafeInteger(maxBytes) || file.size>maxBytes) throw invalid();
      const path='/attachment/content/'+encodeURIComponent(id);
      if (onReference) {
        const response=await transport.readHeaders(path+'?redirect=true');
        if (response.status===303) {
          const ref=mediaReference(response.headers.location);
          if (ref) {references.set(id,ref);onReference(ref);}
        } else checkStatus(response);
      }
      const reply=await transport.readStream(path+'?redirect=false',Math.max(1,file.size));
      checkStatus(reply);
      const bytes=reply.stream;
      if (!bytes) throw invalid();
      // Jira's attachment metadata is authoritative even when the response is chunked.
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
    async verify(reject,attest) {
      if (!completed.size) return;
      const current=await attachmentInventory(transport,project,issue,context,undefined,references);
      for (const id of completed) try {
        const file=availableFile(current,id),original=initial.get(id)!;
        if (file.size!==original.size || file.filename!==original.filename || file.mimeType!==original.mimeType || file.created!==original.created)
          throw new SourceFailure('retry');
        attest?.(id,{publicCommentIds:file.publicCommentIds,issueBody:file.issueBody});
      } catch (error) {
        if (!reject || !(error instanceof SourceFailure)) throw error;
        reject(id,error);
      }
    },
  };
}

export async function readJiraAttachment(transport:PeerTransport,project:SourceProject,issue:SourceIssueIdentity,id:string,maxBytes:number,
  onReference?:((reference:string)=>void),context?:SourceRenderContext) {
  const batch=await beginJiraAttachments(transport,project,issue,context);
  const bytes=await batch.read(id,maxBytes,onReference);
  async function* verified() {
    yield* bytes;
    await batch.verify();
  }
  return Readable.from(verified(),{objectMode:false});
}
