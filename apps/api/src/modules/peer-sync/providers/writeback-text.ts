import {documentToHtml,documentToMarkdown,documentToText,documentVersion,type DocBlock,type RenderContext,type RichDocument} from '@taskcup/shared';
import {SourceFailure,type SourceDescription,type SourceFile,type SourceMarkup,type SourceRenderContext,type SourceWritten} from '../project-source';

type Mark={type:string;attrs?:Record<string,unknown>};
type Node={type:string;attrs?:Record<string,unknown>;content?:Node[];marks?:Mark[]};
// The address a source embeds one of its own files by, or undefined when its text cannot embed that file.
export type FileAddress=(file:SourceFile)=>string|undefined;
export type SourceDocument={document:RichDocument;context:RenderContext};

const attachmentHref=/^\/api\/issues\/[A-Za-z][A-Za-z0-9_]*-\d+\/attachments\/([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})(?:[?#].*)?$/iu;
// An address with a scheme or a host of its own leads outside Taskcup; any other one is a Taskcup page the source cannot open.
const outsideAddress=/^(?:[a-z][a-z\d+.-]*:|\/\/)/iu;
export const taskcupAddress=(href:string)=>!outsideAddress.test(href);
export const attachmentId=(href:string)=>attachmentHref.exec(href)?.[1];
const blockText=(block:DocBlock)=>documentToMarkdown({type:'doc',version:documentVersion,content:[block]});

export const mergeState=({merging}:Pick<SourceRenderContext,'merging'>,source:SourceMarkup,revision?:string)=>
  merging?{merge:{source,...revision!==undefined&&{revision}}}:{};

// What a write left in the source: the text its reply shows, where null is an empty one, or else the text that was sent.
export function writtenText(sent:string|undefined,answer?:unknown):SourceWritten|undefined {
  if (sent===undefined) return;
  return typeof answer==='string' || answer===null?{text:answer??''}:{text:sent,sent:true};
}
// The write has happened whatever its reply looks like.
export const replyFields=(reply:unknown)=>(reply && typeof reply==='object'?reply:{}) as Partial<Record<string,unknown>>;
export function replyJson(body:Buffer):unknown {
  try {return JSON.parse(body.toString('utf8'));}
  catch {return undefined;}
}

// A write the source cannot take as it is. The detail names the field and the cause for the transfer report.
export const writeRefused=(detail:string)=>new SourceFailure('invalid-response',undefined,detail);
export const noFiles:FileAddress=()=>undefined;

// Embedded files and file links of a Taskcup document point to Taskcup copies. Each one gets the address of the
// source's own file, and a file the source does not hold refuses the description instead of leaving a local address there.
export function sourceDocument(description:SourceDescription,address:FileAddress):SourceDocument {
  const urls=new Map<string,string>();
  const file=(id:string)=>{
    const key=id.toLowerCase();
    const known=urls.get(key);
    if (known) return known;
    const found=description.files.get(key);
    const url=found && address(found);
    if (!url) throw writeRefused('description:unmapped-file');
    urls.set(key,url);
    return url;
  };
  const visit=(nodes:readonly Node[]|undefined):Node[]|undefined=>nodes?.map(node=>{
    if (node.type==='media' || node.type==='mediaInline') file(String(node.attrs?.id));
    const {marks:own,...rest}=node;
    // Taskcup addresses keep only their text in the source; a Taskcup file link gets the source's own file.
    const marks=own?.flatMap(mark=>{
      const href=mark.type==='link' && typeof mark.attrs?.href==='string'?mark.attrs.href:undefined;
      if (href===undefined) return [mark];
      const id=attachmentId(href);
      if (id) return [{...mark,attrs:{...mark.attrs,href:file(id)}}];
      return taskcupAddress(href)?[]:[mark];
    });
    return {...rest,...marks?.length&&{marks},...node.content&&{content:visit(node.content)}};
  });
  const document={...description.document,content:visit(description.document.content as Node[]) as DocBlock[]};
  const media=(id:string)=>{
    const found=description.files.get(id.toLowerCase());
    return found && {name:found.name,url:file(id),contentType:found.mediaType};
  };
  return {document,context:{media}};
}

export function sourceMarkdown(description:SourceDescription,address:FileAddress=noFiles) {
  const {document,context}=sourceDocument(description,address);
  return documentToMarkdown(document,{...context,typed:true});
}

// The source's own file addresses are image sources there, unlike Taskcup HTML, which embeds only its own files.
export function sourceHtml(description:SourceDescription,address:FileAddress=noFiles) {
  const {document,context}=sourceDocument(description,address);
  return documentToHtml(document,{...context,externalImages:true});
}

// A source that keeps plain text receives the text Taskcup shows for the document; it cannot embed files.
export function sourcePlainText(description:SourceDescription) {
  const {document,context}=sourceDocument(description,noFiles);
  return documentToText(document,context);
}

// Blocks a source renders around its own description, such as checklists and link attachments, live elsewhere in that source.
// Only the part between them is the description; an edited frame cannot be written back and fails the write.
export function framedMarkdown(description:SourceDescription,sourceHead:readonly DocBlock[],sourceTail:readonly DocBlock[],address:FileAddress=noFiles) {
  const [head,tail]=[sourceHead,sourceTail].map(frame=>description.written?.(frame)??frame) as [readonly DocBlock[],readonly DocBlock[]];
  const {document,context}=sourceDocument(description,address);
  const blocks=document.content;
  const end=blocks.length-tail.length;
  const same=(expected:readonly DocBlock[],from:number)=>expected.every((block,index)=>blockText(block)===blockText(blocks[from+index]!));
  if (end<head.length || !same(head,0) || !same(tail,end)) throw writeRefused('description:frame-changed');
  return documentToMarkdown({type:'doc',version:documentVersion,content:blocks.slice(head.length,end)},{...context,typed:true});
}

// The source text a framed description is compared by: its own text and the frame Taskcup shows around it.
export function framedPairText(text:string,head:readonly DocBlock[],tail:readonly DocBlock[]) {
  return head.length || tail.length?JSON.stringify([head.map(blockText),text,tail.map(blockText)]):text;
}

const day=/^\d{4}-\d{2}-\d{2}$/u;

function checkedDay(date:string) {
  const value=Date.parse(date+'T00:00:00Z');
  if (!day.test(date) || !Number.isFinite(value)) throw writeRefused('dueDate:invalid');
  return value;
}

// A due date moves to the new day at the time of day it already had. A new one takes noon UTC, which stays on the same
// calendar day for readers from UTC-11 to UTC+11.
export function dueTime(previous:string|null|undefined,date:string) {
  checkedDay(date);
  const time=previous?new Date(previous).toISOString().slice(10):'T12:00:00.000Z';
  return date+time;
}

// A due moment the source shows as day `shown` moves by whole days to `date`, so the source shows exactly that day
// in the zone it read the moment in, whichever side of midnight UTC that zone is.
export function shiftedDue(previous:string,shown:string,date:string) {
  const moment=Date.parse(previous);
  if (!Number.isFinite(moment)) throw writeRefused('dueDate:invalid');
  return new Date(moment+checkedDay(date)-checkedDay(shown)).toISOString();
}
