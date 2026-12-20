import {Readable} from 'node:stream';
import {SourceFailure,type SourceAttachmentBatch,type SourceIssueIdentity,type SourceItem,type SourcePage,type SourceProject} from '../project-source';
import type {AzureDevOpsClient} from './azure-devops-http';
import {commentFiles,commentImages,descriptionImages,type ShownImage} from './azure-devops-images';
import {visibleWorkItem} from './azure-devops-issue';
import {azureWebLinks} from './azure-devops-links';
import {cursorOf,keptOrRefused,measuredPictures,nextPictures,resumed,type PicturePlace,type Position} from './azure-devops-pictures';
import {workItemFiles,type AzureFile} from './azure-devops-records';
import {interrupted,recordBudgetMs} from './record-budget';
import {invalid} from './source-http';
import {pauseFor} from './source-pause';

// A file is downloaded by the name and size its page of the inventory gave. The relation's resourceSize, or the size measured for a
// picture, is authoritative. Afterwards only the texts the page was read from are read again: the file must still belong to the work item.
function attachmentBatch(client:AzureDevOpsClient,project:SourceProject,issue:SourceIssueIdentity,items:AzureFile[],place:PicturePlace,team?:string):SourceAttachmentBatch {
  const files=new Map(items.map(file=>[file.id,file])),completed=new Set<string>();
  return {
    async read(id,maxBytes,onReference) {
      const file=files.get(id);
      if (!file) throw new SourceFailure('unavailable');
      if (!Number.isSafeInteger(maxBytes) || file.size>maxBytes) throw invalid();
      const url=client.url(project.id,'wit/attachments/'+encodeURIComponent(id),{fileName:file.name,download:'true'});
      const bytes=await client.download(url,Math.max(1,file.size));
      onReference?.(id);
      async function* verified(stream:Readable) {
        let size=0;
        for await (const chunk of stream) {
          size+=Buffer.byteLength(chunk as Buffer);
          if (size>file!.size) throw invalid();
          yield chunk as Buffer;
        }
        if (size!==file!.size) throw new SourceFailure('retry');
        completed.add(id);
      }
      return Readable.from(verified(bytes),{objectMode:false});
    },
    async verify(reject) {
      if (!completed.size) return;
      const item=await visibleWorkItem(client,project,issue,team),attached=workItemFiles(item).files;
      let images:ShownImage[]=[];
      if ([...completed].some(id=>!attached.has(id))) images=place===undefined?descriptionImages(item,project,client.base):
        (await commentImages(client,project,item,place)).images;
      for (const id of completed) {
        const file=files.get(id)!,relation=attached.get(id),current=relation??images.find(image=>image.id===id);
        if (current?.name===file.name && (relation?.size??file.size)===file.size) continue;
        const error=new SourceFailure(current?'retry':'unavailable');
        if (!reject) throw error;
        reject(id,error);
      }
    },
  };
}

const linksPerPage=25;

// The files and web links of the work item, with the first pictures if the source allows them too.
async function inventory(client:AzureDevOpsClient,project:SourceProject,issue:SourceIssueIdentity,start:Position) {
  const item=await visibleWorkItem(client,project,issue,start.team),{files,problems}=workItemFiles(item);
  const at:Position={...start,team:String(item.fields['System.TeamProject'])};
  const read=new Set(at.read),waiting=[...files.values()].filter(file=>!read.has(file.id)),attached=waiting.slice(0,at.limit);
  const {links}=azureWebLinks(item,client.base),from=at.links??links.length,until=Math.min(from+linksPerPage,links.length);
  const more=until<links.length || attached.length<waiting.length;
  const taken=(position:Position):Position=>({...position,read:[...position.read,...attached.map(file=>file.id)],links:more?until:undefined});
  const own={attached,links:links.slice(from,until),problems:from?[]:problems,taken};
  if (more) return {...own,at};
  return {...own,...await nextPictures(client,project,item,at,new Set(files.keys()))};
}

// Files and web links of the work item come first, then the pictures its texts show, in pages that fit one worker call and
// one transaction. Every call leaves something behind: files, or a cursor that does not repeat what it has read. A page whose files the
// source refuses continues from `resume` with half as many of them.
export async function azureAttachments(client:AzureDevOpsClient,project:SourceProject,issue:SourceIssueIdentity,cursor:string|null):Promise<SourcePage<SourceItem>> {
  const start=resumed(cursor);
  const found=start.queue?{at:start,attached:[],links:[],problems:[],taken:(position:Position)=>position}:await inventory(client,project,issue,start);
  if (found.stopped) return {items:[],next:keptOrRefused(cursor,found.at,found.stopped)};
  const pictures=await measuredPictures(client,project,found.at);
  if (pictures.stopped) return {items:[],problems:pictures.problems,next:keptOrRefused(cursor,pictures.at,pictures.stopped)};
  const {queue,team}=found.at,items=[...found.attached,...pictures.items],next=found.taken(pictures.rest);
  const ended=next.ended && !next.queue && next.links===undefined;
  return {items,links:found.links,problems:[...found.problems,...pictures.problems],next:ended?null:cursorOf(next),
    ...items.length && {attachmentBatch:attachmentBatch(client,project,issue,items,queue?.comments,team),
      resume:cursorOf({...pictures.at,limit:Math.max(1,Math.floor(items.length/2))})}};
}

// The files the work item still shows, without their sizes.
export async function shownAzureFiles(client:AzureDevOpsClient,project:SourceProject,issue:SourceIssueIdentity,cursor:string|null) {
  const start=resumed(cursor);
  if (cursor!==null && start.ended) return {ids:start.read,page:cursor,done:true};
  const item=await visibleWorkItem(client,project,issue,start.team);
  const {at,stopped}=await nextPictures(client,project,item,{...start,team:String(item.fields['System.TeamProject']),
    read:[...new Set([...start.read,...workItemFiles(item).files.keys()])]},new Set(),false);
  return {ids:at.read,page:stopped?keptOrRefused(cursor,at,stopped):cursorOf(at),done:Boolean(at.ended)};
}

// Every answer comes from the work item and the comments as they are now.
export async function goneAzureFiles(client:AzureDevOpsClient,project:SourceProject,issue:SourceIssueIdentity,page:string,
  files:{id:string;comments:string[]}[]) {
  const gone=new Map<string,boolean>(),started=Date.now(),comments=new Map<string,Set<string>|undefined>();
  try {
    const item=await visibleWorkItem(client,project,issue,resumed(page).team);
    const shown=new Set([...workItemFiles(item).files.keys(),...descriptionImages(item,project,client.base).map(image=>image.id)]);
    for (const file of files) {
      let present:boolean|undefined=shown.has(file.id);
      for (const id of present?[]:file.comments) {
        if (gone.size && Date.now()-started>=recordBudgetMs) return gone;
        if (!comments.has(id)) comments.set(id,await commentFiles(client,project,item,id));
        // A comment that cannot be read may still show the file.
        if (comments.get(id)?.has(file.id)??true) {present=true;break;}
      }
      gone.set(file.id,!present);
    }
  } catch (error) {
    if (!interrupted(error)) throw error;
    if (error instanceof SourceFailure) pauseFor(error.retryAfterMs);
  }
  return gone;
}

// One file without its page: the pages are read until one of them has it.
export async function readAzureAttachment(client:AzureDevOpsClient,project:SourceProject,issue:SourceIssueIdentity,id:string,
  maxBytes:number,onReference?:(reference:string)=>void) {
  const seen=new Set<string>();
  let page=await azureAttachments(client,project,issue,null);
  while (page.next!==null && !page.items.some(item=>item.id===id)) {
    if (seen.has(page.next)) throw new SourceFailure('invalid-response');
    seen.add(page.next);
    page=await azureAttachments(client,project,issue,page.next);
  }
  const batch=page.attachmentBatch!,bytes=await batch.read(id,maxBytes,onReference);
  async function* verified() {
    yield* bytes;
    await batch.verify();
  }
  return Readable.from(verified(),{objectMode:false});
}
