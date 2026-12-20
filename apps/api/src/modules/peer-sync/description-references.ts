import type {RichDocument} from '@taskcup/shared';
import {attachmentId,taskcupAddress} from './providers/writeback-text';

type Mark={type:string;attrs?:Record<string,unknown>};
type Node={type:string;attrs?:Record<string,unknown>;content?:Node[];marks?:Mark[];text?:string};

const linkOf=(node:Node)=>{
  const href=node.marks?.find(mark=>mark.type==='link')?.attrs?.href;
  return typeof href==='string'?href:undefined;
};

function visit(document:RichDocument|null|undefined,each:(node:Node,siblings:readonly Node[])=>void) {
  const walk=(nodes:readonly Node[]|undefined)=>nodes?.forEach(node=>{
    each(node,nodes);
    walk(node.content);
  });
  walk(document?.content as Node[]|undefined);
}

// The Taskcup files a description shows, embedded or linked: the source gets its own address for each of them.
export function documentFiles(document:RichDocument|null|undefined) {
  const files=new Set<string>();
  visit(document,node=>{
    const linked=linkOf(node),id=node.type==='media' || node.type==='mediaInline'?String(node.attrs?.id):linked && attachmentId(linked);
    if (id) files.add(id.toLowerCase());
  });
  return [...files];
}

// Where each linked text leads outside Taskcup. A Taskcup page keeps only its text in the source, and a source may show its own
// issue as a Taskcup one, so only addresses outside both are compared.
function outsideLinks(document:RichDocument|null|undefined) {
  const links=new Map<string,Set<string>>();
  visit(document,(node,siblings)=>{
    const href=linkOf(node);
    if (href===undefined || taskcupAddress(href) || node.text===undefined) return;
    const index=siblings.indexOf(node);
    if (index>0 && linkOf(siblings[index-1]!)===href) return;
    let text='';
    for (const next of siblings.slice(index)) {
      if (linkOf(next)!==href) break;
      text+=next.text??'';
    }
    const key=text.replace(/\s+/gu,' ').trim();
    links.set(key,(links.get(key)??new Set()).add(href));
  });
  return links;
}

// The same text linked on both sides leads to the same places. A link only one side has is formatting there: a source in plain
// text keeps none.
export function sameLinks(left:RichDocument|null|undefined,right:RichDocument|null|undefined) {
  const theirs=outsideLinks(right);
  return [...outsideLinks(left)].every(([text,hrefs])=>{
    const other=theirs.get(text);
    return !other || other.size===hrefs.size && [...hrefs].every(href=>other.has(href));
  });
}
