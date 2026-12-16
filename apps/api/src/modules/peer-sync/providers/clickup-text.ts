import {checkDocument,clipCharacters,documentLimits,documentToText,documentVersion,markdownToDocument,plainTextDocument,safeHref,
  type DocBlock,type DocInline,type DocListItem,type DocMark,type DocTaskItem,type RichDocument} from '@taskcup/shared';
import type {SourceText} from '../project-source';

export type ClickUpChecklist={id:string;name:string;orderindex:number;items:{id:string;name:string;orderindex:number;resolved:boolean}[]};
export type ClickUpOperation={text:string;attributes?:Record<string,unknown>};

const forbidden=/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\p{Cs}]/gu;
const clean=(value:string)=>value.replace(forbidden,'�');
const taskLocalId=(id:string)=>/^[A-Za-z0-9_-]{1,64}$/u.test(id)?id:id.replace(/[^A-Za-z0-9_-]/gu,'').slice(0,64)||'item';

function finish(blocks:DocBlock[],plain:string):SourceText {
  const document:RichDocument={type:'doc',version:documentVersion,content:blocks};
  const checked=checkDocument(document);
  if (checked.ok) return {text:documentToText(checked.document),document:checked.document,warnings:[]};
  const text=clipCharacters(clean(plain),documentLimits.maxText);
  const fallback=plainTextDocument(text);
  return {text,document:checkDocument(fallback).ok?fallback:{type:'doc',version:documentVersion,content:[{type:'codeBlock',content:[{type:'text',text}]}]},
    warnings:[checked.problem.limit?'document-limit':'unsupported-format:clickup']};
}

export function checklistBlocks(lists:readonly ClickUpChecklist[]):DocBlock[] {
  return [...lists].sort((a,b)=>a.orderindex-b.orderindex).flatMap(list=>{
    const items=[...list.items].sort((a,b)=>a.orderindex-b.orderindex).map((item):DocTaskItem=>({type:'taskItem',
      attrs:{localId:taskLocalId(item.id),state:item.resolved?'DONE':'TODO'},...item.name.trim()&&{content:[{type:'text',text:clean(item.name)}]}}));
    const title:DocBlock={type:'paragraph',...list.name.trim()&&{content:[{type:'text',text:clean(list.name),marks:[{type:'strong'}]}]}};
    return items.length?[title,{type:'taskList',content:items}]:[title];
  });
}

function checklistText(lists:readonly ClickUpChecklist[]) {
  return lists.map(list=>[list.name,...list.items.map(item=>(item.resolved?'[x] ':'[ ] ')+item.name)].join('\n')).join('\n\n');
}

export function clickUpDescription(markdown:string|null|undefined,plain:string|null|undefined,checklists:readonly ClickUpChecklist[]):SourceText {
  const source=clean(markdown??plain??'');
  const body=markdown!=null?markdownToDocument(source).content:plainTextDocument(source).content;
  const blocks=[...body,...checklistBlocks(checklists)];
  if (!blocks.length) return {text:'',document:{type:'doc',version:documentVersion,content:[]},warnings:[]};
  return finish(blocks,[plain??source,checklistText(checklists)].filter(Boolean).join('\n\n'));
}

function marks(attributes:Record<string,unknown>):DocMark[] {
  const result:DocMark[]=[];
  if (attributes.bold===true) result.push({type:'strong'});
  if (attributes.italic===true) result.push({type:'em'});
  if (attributes.underline===true) result.push({type:'underline'});
  if (attributes.strike===true) result.push({type:'strike'});
  if (attributes.code===true) result.push({type:'code'});
  const href=typeof attributes.link==='string'?safeHref(attributes.link):null;
  if (href) result.push({type:'link',attrs:{href}});
  return result;
}

type Line={inline:DocInline[];attributes:Record<string,unknown>};

function lineBlock({inline,attributes}:Line):DocBlock {
  const content=inline.length?{content:inline}:{};
  const header=attributes.header;
  if (typeof header==='number' && Number.isInteger(header) && header>=1 && header<=6)
    return {type:'heading',attrs:{level:header as 1|2|3|4|5|6},...content};
  if (attributes['code-block']!==undefined && attributes['code-block']!==false)
    return {type:'codeBlock',...inline.length&&{content:[{type:'text',text:inline.map(node=>node.type==='text'?node.text:'').join('')}]}};
  if (attributes.blockquote===true) return {type:'blockquote',content:[{type:'paragraph',...content}]};
  return {type:'paragraph',...content};
}

function listKind(attributes:Record<string,unknown>) {
  const list=attributes.list;
  return list==='bullet'||list==='ordered'||list==='checked'||list==='unchecked'?list:undefined;
}

function blocksFrom(lines:Line[]):DocBlock[] {
  const blocks:DocBlock[]=[];
  for (const [index,line] of lines.entries()) {
    const kind=listKind(line.attributes);
    if (!kind) {blocks.push(lineBlock(line));continue;}
    const previous=blocks.at(-1);
    if (kind==='checked' || kind==='unchecked') {
      const item:DocTaskItem={type:'taskItem',attrs:{localId:'clickup-'+(index+1),state:kind==='checked'?'DONE':'TODO'},...line.inline.length&&{content:line.inline}};
      if (previous?.type==='taskList') previous.content.push(item);
      else blocks.push({type:'taskList',content:[item]});
      continue;
    }
    const item:DocListItem={type:'listItem',content:[{type:'paragraph',...line.inline.length&&{content:line.inline}}]};
    const type=kind==='bullet'?'bulletList':'orderedList';
    if (previous?.type===type) previous.content.push(item);
    else blocks.push({type,content:[item]});
  }
  return blocks;
}

export function clickUpComment(operations:readonly ClickUpOperation[],plain:string):SourceText {
  const lines:Line[]=[];
  let inline:DocInline[]=[];
  for (const operation of operations) {
    const attributes=operation.attributes??{};
    const parts=clean(operation.text).split('\n');
    for (const [index,part] of parts.entries()) {
      if (part) {
        const applied=marks(attributes);
        inline.push({type:'text',text:part,...applied.length&&{marks:applied}});
      }
      if (index<parts.length-1) {
        lines.push({inline,attributes});
        inline=[];
      }
    }
  }
  if (inline.length) lines.push({inline,attributes:{}});
  while (lines.length && !lines.at(-1)!.inline.length && !listKind(lines.at(-1)!.attributes)) lines.pop();
  if (!lines.length) return finish(plainTextDocument(clean(plain)).content,plain);
  return finish(blocksFrom(lines),plain);
}
