import {checkDocument,clipCharacters,documentLimits,documentToText,markdownToDocument,plainTextDocument,safeHref,
  type DocBlock,type DocInline,type DocTaskItem,type RichDocument} from '@taskcup/shared';
import type {SourceText} from '../project-source';

export type TrelloChecklist={id:string;name:string;pos:number;checkItems:{id:string;name:string;state:'complete'|'incomplete';pos:number}[]};
export type TrelloLink={name:string;url:string};

const forbiddenText=/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\p{Cs}]/gu;
const clean=(value:string)=>value.replace(forbiddenText,'�');
const inline=(value:string):DocInline[]=>value.trim()?[{type:'text',text:clean(value)}]:[];
const byPosition=<T extends {pos:number}>(items:T[])=>[...items].sort((a,b)=>a.pos-b.pos);

function checklistBlocks(checklists:TrelloChecklist[]):DocBlock[] {
  return byPosition(checklists).flatMap(list=>{
    const items=byPosition(list.checkItems).map((item):DocTaskItem=>{
      const content=inline(item.name);
      return {type:'taskItem',attrs:{localId:item.id,state:item.state==='complete'?'DONE':'TODO'},...content.length>0&&{content}};
    });
    const title=inline(list.name);
    const heading:DocBlock={type:'heading',attrs:{level:3},...title.length>0&&{content:title}};
    return items.length?[heading,{type:'taskList',content:items}]:[heading];
  });
}

function linkBlocks(links:TrelloLink[]):DocBlock[] {
  if (!links.length) return [];
  return [{type:'bulletList',content:links.map(link=>{
    const href=safeHref(link.url);
    const text=clean(link.name.trim()||link.url);
    return {type:'listItem',content:[{type:'paragraph',content:[{type:'text',text,...href&&{marks:[{type:'link',attrs:{href}}]}}]}]};
  })}];
}

function plainFallback(text:string):RichDocument {
  const plain=plainTextDocument(text);
  return checkDocument(plain).ok?plain:{type:'doc',version:1,content:[{type:'codeBlock',content:[{type:'text',text}]}]};
}

function fallbackText(markdown:string,checklists:TrelloChecklist[],links:TrelloLink[]) {
  const lines=[markdown,...byPosition(checklists).flatMap(list=>[list.name,...byPosition(list.checkItems)
    .map(item=>(item.state==='complete'?'[x] ':'[ ] ')+item.name)]),...links.map(link=>link.name+' '+link.url)];
  return clipCharacters(clean(lines.filter(Boolean).join('\n')),documentLimits.maxText);
}

// The blocks trelloText puts around a card description: the full name of an overlong card before it, checklists and links after it.
export function trelloFrame(overflowName:string|null,checklists:TrelloChecklist[],links:TrelloLink[]) {
  const name=overflowName===null?'':clean(overflowName);
  return {head:name.trim()?markdownToDocument(name).content:[],tail:[...checklistBlocks(checklists),...linkBlocks(links)]};
}

// Card descriptions and comments are Markdown. Checklists and link attachments have no
// counterpart on a Taskcup issue, so they follow the description as task lists and links.
export function trelloText(markdown:string,checklists:TrelloChecklist[]=[],links:TrelloLink[]=[],warnings:string[]=[]):SourceText {
  const source=clean(markdown);
  const content=[...source.trim()?markdownToDocument(source).content:[],...checklistBlocks(checklists),...linkBlocks(links)];
  const checked=checkDocument({type:'doc',version:1,content});
  if (checked.ok) return {text:documentToText(checked.document),document:checked.document,warnings};
  const text=fallbackText(source,checklists,links);
  return {text,document:plainFallback(text),warnings:[...warnings,'document-limit']};
}
