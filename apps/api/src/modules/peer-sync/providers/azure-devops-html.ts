import {Parser} from 'htmlparser2';
import {documentLimits} from '@taskcup/shared';
import type {SourceRenderContext,SourceText} from '../project-source';
import {convertAdf} from './jira-adf';

type Element={tag:string;attrs:Record<string,string>;children:Child[]};
type Child=Element|string;
type Mark={type:string;attrs?:Record<string,unknown>};
type Node={type:string;attrs?:Record<string,unknown>;content?:Node[];text?:string;marks?:Mark[]};

const voidTags=new Set(['area','base','br','col','embed','hr','img','input','link','meta','source','track','wbr']);
const hiddenTags=new Set(['script','style','head','title','template','noscript','iframe','object','svg','math','button','select','textarea']);
const blockTags=new Set(['p','div','section','article','header','footer','main','aside','nav','figure','figcaption','center','address',
  'h1','h2','h3','h4','h5','h6','ul','ol','li','dl','dt','dd','blockquote','pre','hr','table','thead','tbody','tfoot','tr','td','th',
  'details','summary','form','fieldset']);
const simpleMarks=new Map([['strong','strong'],['b','strong'],['em','em'],['i','em'],['u','underline'],['ins','underline'],
  ['s','strike'],['strike','strike'],['del','strike'],['code','code'],['kbd','code'],['samp','code'],['tt','code']]);
const attachmentPath=/\/_apis\/wit\/attachments\/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/iu;
const mention=/^version:[\d.]+,\{?([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\}?$/iu;

export function azureAttachmentId(url:string,base?:string) {
  try {return attachmentPath.exec(new URL(url,base).pathname)?.[1]?.toLowerCase();}
  catch {return;}
}

function parse(html:string) {
  const root:Element={tag:'#root',attrs:{},children:[]};
  const stack=[root];
  const parser=new Parser({
    onopentag(tag,attrs) {
      const element:Element={tag,attrs,children:[]};
      stack[stack.length-1]!.children.push(element);
      if (!voidTags.has(tag)) stack.push(element);
    },
    ontext(text) {stack[stack.length-1]!.children.push(text);},
    onclosetag(tag) {
      if (voidTags.has(tag)) return;
      for (let index=stack.length-1;index>0;index--) if (stack[index]!.tag===tag) {stack.length=index;return;}
    },
  },{decodeEntities:true,lowerCaseTags:true,lowerCaseAttributeNames:true});
  parser.end(html);
  return root;
}

// The addresses of the pictures the text shows, in reading order.
export function azureHtmlImages(html:string|undefined) {
  if (!html || !/<img\b/iu.test(html)) return [];
  const sources:string[]=[],pending:Child[]=[parse(html)];
  while (pending.length) {
    const node=pending.pop()!;
    if (typeof node==='string' || hiddenTags.has(node.tag)) continue;
    if (node.tag==='img' && node.attrs.src?.trim()) sources.push(node.attrs.src.trim());
    for (let index=node.children.length-1;index>=0;index--) pending.push(node.children[index]!);
  }
  return sources;
}

function textContent(node:Child):string {
  if (typeof node==='string') return node;
  if (hiddenTags.has(node.tag)) return '';
  if (node.tag==='br') return '\n';
  return node.children.map(textContent).join('');
}

const text=(value:string,marks:Mark[]=[]):Node=>({type:'text',text:value,...marks.length>0 && {marks}});
const paragraph=(content:Node[]=[]):Node=>({type:'paragraph',...content.length>0 && {content}});

function withMark(marks:Mark[],mark:Mark) {
  if (marks.some(existing=>existing.type===mark.type)) return marks;
  if (mark.type==='code') return [...marks.filter(existing=>existing.type==='link'),mark];
  if (marks.some(existing=>existing.type==='code') && mark.type!=='link') return marks;
  return [...marks,mark];
}

function trimmed(content:Node[]) {
  const result=content.filter(node=>node.type!=='text' || node.text);
  const first=result[0],last=result[result.length-1];
  if (first?.type==='text') first.text=first.text!.replace(/^ +/u,'');
  if (last?.type==='text') last.text=last.text!.replace(/ +$/u,'');
  return result.filter(node=>node.type!=='text' || node.text);
}

function count(value:string|undefined) {
  const number=Number(value);
  return Number.isInteger(number) && number>0 && number<=1000?number:undefined;
}

class HtmlReader {
  constructor(private readonly base:string) {}

  blocks(children:Child[],depth:number):Node[] {
    const output:Node[]=[];
    let inline:Node[]=[];
    const flush=()=>{
      const content=trimmed(inline);
      inline=[];
      if (!content.length) return;
      if (content.every(node=>node.type==='media' || node.type==='hardBreak')) {
        for (const node of content) if (node.type==='media') output.push({type:'mediaSingle',content:[node]});
        return;
      }
      output.push(paragraph(content.map(node=>node.type==='media'?{...node,type:'mediaInline'}:node)));
    };
    for (const child of children) {
      if (typeof child!=='string' && blockTags.has(child.tag)) {
        flush();
        output.push(...this.block(child,depth+1));
      } else inline.push(...this.inline(child,[],depth+1));
    }
    flush();
    return output;
  }

  private block(element:Element,depth:number):Node[] {
    if (depth>documentLimits.maxDepth) return [paragraph(trimmed([text(textContent(element).replace(/\s+/gu,' '))]))];
    const {tag,children}=element;
    if (/^h[1-6]$/u.test(tag)) return [{type:'heading',attrs:{level:Number(tag[1])},content:trimmed(this.inlineAll(children,depth))}];
    if (tag==='ul' || tag==='ol') {
      const items=this.items(children,depth);
      if (!items.length) return [];
      const order=tag==='ol'?count(element.attrs.start):undefined;
      return [{type:tag==='ul'?'bulletList':'orderedList',...order!==undefined && order!==1 && {attrs:{order}},content:items}];
    }
    if (tag==='blockquote') {
      const content=this.blocks(children,depth);
      return [{type:'blockquote',content:content.length?content:[paragraph()]}];
    }
    if (tag==='pre') {
      const value=textContent(element).replace(/\r\n?/gu,'\n').replace(/\n$/u,'');
      // A code element names its language as Taskcup writes it: <pre><code class="language-x">.
      const code=element.children.find((child):child is Element=>typeof child!=='string' && child.tag==='code');
      const language=/(?:^|\s)language-([a-z0-9+#.-]{1,32})(?:\s|$)/iu.exec(code?.attrs.class??'')?.[1]?.toLowerCase();
      return [{type:'codeBlock',...language && {attrs:{language}},...value && {content:[text(value)]}}];
    }
    if (tag==='hr') return [{type:'rule'}];
    if (tag==='table') {
      const rows=this.rows(children,depth);
      return rows.length?[{type:'table',content:rows}]:[];
    }
    return this.blocks(children,depth);
  }

  private items(children:Child[],depth:number):Node[] {
    const items:Node[]=[];
    for (const child of children) {
      if (typeof child==='string' && !child.trim()) continue;
      const content=typeof child!=='string' && child.tag==='li'?this.blocks(child.children,depth):this.blocks([child],depth);
      items.push({type:'listItem',content:content.length?content:[paragraph()]});
    }
    return items;
  }

  private rows(children:Child[],depth:number):Node[] {
    const rows:Node[]=[];
    for (const child of children) {
      if (typeof child==='string') continue;
      if (['thead','tbody','tfoot'].includes(child.tag)) rows.push(...this.rows(child.children,depth+1));
      else if (child.tag==='tr') {
        const cells=child.children.flatMap(cell=>{
          if (typeof cell==='string' || (cell.tag!=='td' && cell.tag!=='th')) return [];
          const content=this.blocks(cell.children,depth+1);
          const colspan=count(cell.attrs.colspan),rowspan=count(cell.attrs.rowspan);
          const attrs={...colspan!==undefined && colspan>1 && {colspan},...rowspan!==undefined && rowspan>1 && {rowspan}};
          return [{type:cell.tag==='th'?'tableHeader':'tableCell',...Object.keys(attrs).length>0 && {attrs},
            content:content.length?content:[paragraph()]}];
        });
        if (cells.length) rows.push({type:'tableRow',content:cells});
      }
    }
    return rows;
  }

  private inlineAll(children:Child[],depth:number,marks:Mark[]=[]) {
    return children.flatMap(child=>this.inline(child,marks,depth+1));
  }

  private inline(node:Child,marks:Mark[],depth:number):Node[] {
    if (typeof node==='string') {
      const value=node.replace(/\s+/gu,' ');
      return value?[text(value,marks)]:[];
    }
    if (hiddenTags.has(node.tag)) return [];
    if (depth>documentLimits.maxDepth) {
      const value=textContent(node).replace(/\s+/gu,' ');
      return value?[text(value,marks)]:[];
    }
    const {tag,attrs,children}=node;
    if (tag==='br') return [{type:'hardBreak'}];
    if (tag==='img') return this.image(attrs,marks);
    const simple=simpleMarks.get(tag);
    if (simple) return this.inlineAll(children,depth,withMark(marks,{type:simple}));
    if (tag==='sub' || tag==='sup') return this.inlineAll(children,depth,withMark(marks,{type:'subsup',attrs:{type:tag}}));
    if (tag==='a') {
      const person=mention.exec(attrs['data-vss-mention']??'')?.[1];
      if (person) return [{type:'mention',attrs:{id:person.toLowerCase(),text:textContent(node).trim()}}];
      const href=attrs.href?.trim();
      if (href && !href.startsWith('#')) return this.inlineAll(children,depth,withMark(marks,{type:'link',attrs:{href:this.absolute(href)}}));
    }
    return this.inlineAll(children,depth,marks);
  }

  private image(attrs:Record<string,string>,marks:Mark[]):Node[] {
    const source=attrs.src?.trim()??'';
    const alt=attrs.alt?.trim();
    const id=source?azureAttachmentId(source,this.base):undefined;
    if (id) return [{type:'media',attrs:{type:'file',id,...alt && {alt}}}];
    const label=alt||source;
    if (!label) return [];
    return [text(label,source && !source.startsWith('data:')?withMark(marks,{type:'link',attrs:{href:this.absolute(source)}}):marks)];
  }

  private absolute(href:string) {
    try {return new URL(href,this.base+'/').href;}
    catch {return href;}
  }
}

export function azureHtmlDocument(html:string,base:string) {
  return {type:'doc',version:1,content:new HtmlReader(base).blocks(parse(html).children,0)};
}

export function convertAzureHtml(html:string|null|undefined,context:SourceRenderContext & {baseUrl:string}):SourceText {
  if (!html?.trim()) return convertAdf(null,context);
  return convertAdf(azureHtmlDocument(html,context.baseUrl),context);
}
