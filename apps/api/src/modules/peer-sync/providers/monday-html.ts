import {checkDocument,clipCharacters,documentLimits,documentToText,emptyDocument,markdownToDocument,plainTextDocument} from '@taskcup/shared';
import {parseDocument} from 'htmlparser2';
import type {SourceText} from '../project-source';

type ChildNode=ReturnType<typeof parseDocument>['children'][number];
type Element=Extract<ChildNode,{attribs:unknown}>;

const blocks=new Set(['p','div','ul','ol','li','pre','blockquote','h1','h2','h3','h4','h5','h6','table','tr','hr']);
const forbidden=/[\0\p{Cs}]/gu;
const maxDepth=32;

function depth(nodes:ChildNode[]) {
  let deepest=0;
  const pending=nodes.map(node=>({node,level:1}));
  for (let next=pending.pop();next;next=pending.pop()) {
    deepest=Math.max(deepest,next.level);
    if (next.node.type==='tag' && next.level<=maxDepth) pending.push(...next.node.children.map(node=>({node,level:next!.level+1})));
  }
  return deepest;
}
const escape=(text:string)=>text.replace(/[\\`*_[\]<>#!|~]/gu,'\\$&').replace(/^(\s*)([-+]|\d+\.)(?=\s)/gmu,'$1\\$2');
const link=(href:string|undefined)=>href && /^(?:https?:|mailto:)/iu.test(href)?href.replace(/[()\s]/gu,character=>'%'+character.charCodeAt(0).toString(16).toUpperCase().padStart(2,'0')):undefined;

function inline(nodes:ChildNode[]):string {
  return nodes.map(node=>{
    if (node.type==='text') return escape(node.data.replace(/\s+/gu,' '));
    if (node.type!=='tag') return '';
    const element=node,inner=()=>inline(element.children);
    switch (element.name) {
      case 'br':return '\\\n';
      case 'strong':case 'b':{const text=inner().trim();return text?'**'+text+'**':'';}
      case 'em':case 'i':{const text=inner().trim();return text?'*'+text+'*':'';}
      case 'code':return '`'+element.children.map(text).join('').replace(/`/gu,'\'')+'`';
      case 'a':{
        const href=element.attribs['data-mention-type']?undefined:link(element.attribs.href);
        const label=inner().trim();
        return href?'['+(label||escape(href))+']('+href+')':label;
      }
      case 'img':{
        const src=link(element.attribs.src);
        return src?'['+escape(element.attribs.alt?.trim()||'image')+']('+src+')':'';
      }
      default:return blocks.has(element.name)?' '+block(element,'').trim()+' ':inner();
    }
  }).join('');
}

function text(node:ChildNode):string {
  if (node.type==='text') return node.data;
  return node.type==='tag'?node.children.map(text).join(''):'';
}

function list(element:Element,indent:string,ordered:boolean) {
  let index=0;
  return element.children.filter((child):child is Element=>child.type==='tag' && child.name==='li').map(child=>{
    const marker=ordered?(++index)+'. ':'- ';
    return indent+marker+block(child,indent+' '.repeat(marker.length)).trimStart();
  }).join('\n')+'\n\n';
}

function block(element:Pick<Element,'children'>,indent:string):string {
  const parts:string[]=[];
  let run:ChildNode[]=[];
  const flush=()=>{
    const line=inline(run).replace(/[ \t]+/gu,' ').replace(/(?:\\\n\s*)+$/u,'').replace(/^\s*(?:\\\n\s*)+/u,'').trim();
    if (line) parts.push(indent+line.replace(/\n/gu,'\n'+indent)+'\n\n');
    run=[];
  };
  for (const child of element.children) {
    if (child.type!=='tag' || !blocks.has(child.name)) {run.push(child);continue;}
    flush();
    const node=child;
    if (node.name==='ul' || node.name==='ol') parts.push(list(node,indent,node.name==='ol'));
    else if (node.name==='pre') parts.push(indent+'```\n'+text(node).replace(/```/gu,'\'\'\'')+'\n```\n\n');
    else if (node.name==='blockquote') parts.push(block(node,'').trim().split('\n').map(line=>indent+'> '+line).join('\n')+'\n\n');
    else if (/^h[1-6]$/u.test(node.name)) parts.push(indent+'#'.repeat(Number(node.name[1]))+' '+inline(node.children).trim()+'\n\n');
    else if (node.name==='hr') parts.push(indent+'---\n\n');
    else if (node.name==='tr') parts.push(indent+node.children.map(cell=>inline(cell.type==='tag'?cell.children:[]).trim()).filter(Boolean).join(' · ')+'\n\n');
    else parts.push(block(node,indent));
  }
  flush();
  return parts.join('');
}

export function mondayHtmlText(html:string|null|undefined,fallback?:string|null):SourceText {
  const source=(html??'').replace(forbidden,'�');
  if (!source.trim()) {
    const plain=(fallback??'').replace(forbidden,'�');
    return plain.trim()?{text:plain,document:plainTextDocument(plain),warnings:[]}:{text:'',document:emptyDocument(),warnings:[]};
  }
  const root=parseDocument(source,{decodeEntities:true});
  const checked=depth(root.children)<=maxDepth?checkDocument(markdownToDocument(block(root,'').trim())):undefined;
  if (checked?.ok) return {text:documentToText(checked.document),document:checked.document,warnings:[]};
  const plain=clipCharacters((fallback??root.children.map(text).join('')).replace(forbidden,'�'),documentLimits.maxText);
  return {text:plain,document:plainTextDocument(plain),warnings:['document-limit']};
}
