import {parseDocument} from 'htmlparser2';
import type {SourcePerson,SourceRenderContext,SourceText} from '../project-source';
import {convertAdf} from './jira-adf';
import {asanaTaskUrl,gid,label} from './asana-http';
import {sourcePerson} from './source-people';

type Dom=ReturnType<typeof parseDocument>['children'][number];
type Element=Extract<Dom,{attribs:Record<string,string>}>;
type Mark={type:string;attrs?:Record<string,unknown>};
type Node={type:string;attrs?:Record<string,unknown>;content?:Node[];text?:string;marks?:Mark[]};
type Context=SourceRenderContext & {baseUrl:string};

const markTags=new Map<string,Mark>([['strong',{type:'strong'}],['b',{type:'strong'}],['em',{type:'em'}],['i',{type:'em'}],
  ['u',{type:'underline'}],['s',{type:'strike'}],['code',{type:'code'}]]);
const blockTags=new Set(['body','p','div','ul','ol','h1','h2','h3','h4','h5','h6','hr','blockquote','pre','img','table','object']);
const containers=new Set(['body','p','div']);
const paragraph=(content:Node[]):Node=>content.length?{type:'paragraph',content}:{type:'paragraph'};

const isElement=(node:Dom):node is Element=>'attribs' in node;
function textContent(node:Dom):string {
  if (node.type==='text') return node.data;
  return isElement(node)?node.children.map(textContent).join(''):'';
}
const positive=(value:string|undefined)=>{
  const number=Number(value);
  return Number.isInteger(number) && number>1 && number<=1000?number:undefined;
};

class AsanaRichText {
  readonly people=new Map<string,SourcePerson>();
  constructor(private readonly baseUrl:string) {}

  blocks(children:Dom[]):Node[] {
    const result:Node[]=[];
    let line:Node[]=[],blank=false;
    const flush=()=>{
      if (line.length) result.push(paragraph(line));
      line=[];
    };
    const emit=(node:Node)=>{line.push(node);blank=false;};
    // Asana separates paragraphs with newline characters; a repeated newline keeps an empty line.
    const newline=()=>{
      if (line.length) flush();
      else if (blank) result.push(paragraph([]));
      blank=true;
    };
    for (const child of children) {
      if (isElement(child) && blockTags.has(child.name)) {
        flush();
        blank=false;
        result.push(...this.block(child));
      } else this.inline(child,[],emit,newline);
    }
    flush();
    return result;
  }

  private inline(node:Dom,marks:Mark[],emit:(node:Node)=>void,newline:()=>void) {
    if (node.type==='text') {
      node.data.split('\n').forEach((part,index)=>{
        if (index) newline();
        if (part) emit({type:'text',text:part,...marks.length&&{marks}});
      });
      return;
    }
    if (!isElement(node)) return;
    if (node.name==='br') {emit({type:'hardBreak'});return;}
    const mark=markTags.get(node.name);
    if (mark) {
      for (const child of node.children) this.inline(child,[...marks,mark],emit,newline);
      return;
    }
    if (node.name==='a') {
      const id=gid.safeParse(node.attribs['data-asana-gid']);
      const text=textContent(node);
      if (node.attribs['data-asana-type']==='user' && id.success) {
        const person=sourcePerson({id:id.data,names:[label(text.replace(/^@/u,''),id.data)],active:true});
        this.people.set(id.data,person);
        emit({type:'mention',attrs:{id:id.data,text:'@'+person.name}});
        return;
      }
      const href=node.attribs.href||(id.success?asanaTaskUrl(this.baseUrl,id.data):null);
      if (!href) {
        for (const child of node.children) this.inline(child,marks,emit,newline);
        return;
      }
      const link={type:'link',attrs:{href}};
      if (!text) emit({type:'text',text:href,marks:[...marks,link]});
      else for (const child of node.children) this.inline(child,[...marks,link],emit,newline);
      return;
    }
    for (const child of node.children) this.inline(child,marks,emit,newline);
  }

  private inlineOnly(children:Dom[]) {
    const content:Node[]=[];
    for (const child of children) this.inline(child,[],node=>content.push(node),()=>content.push({type:'hardBreak'}));
    return content;
  }

  private block(node:Element):Node[] {
    const name=node.name;
    if (containers.has(name)) return this.blocks(node.children);
    if (name==='ul' || name==='ol') {
      const items=node.children.filter(isElement).filter(child=>child.name==='li').map(item=>{
        const content=this.blocks(item.children);
        return {type:'listItem',content:content.length?content:[paragraph([])]};
      });
      return items.length?[{type:name==='ul'?'bulletList':'orderedList',content:items}]:[];
    }
    if (/^h[1-6]$/u.test(name)) {
      const content=this.inlineOnly(node.children);
      return [{type:'heading',attrs:{level:Number(name.slice(1))},...content.length?{content}:{}}];
    }
    if (name==='hr') return [{type:'rule'}];
    if (name==='blockquote') {
      const content=this.blocks(node.children);
      return [{type:'blockquote',content:content.length?content:[paragraph([])]}];
    }
    if (name==='pre') {
      const language=node.attribs['data-language']?.trim().toLowerCase();
      const text=textContent(node);
      return [{type:'codeBlock',...language?{attrs:{language}}:{},...text?{content:[{type:'text',text}]}:{}}];
    }
    if (name==='img') {
      const id=gid.safeParse(node.attribs['data-asana-gid']);
      if (!id.success || node.attribs['data-asana-deleted']==='true') return [];
      return [{type:'mediaSingle',content:[{type:'media',attrs:{type:'file',id:id.data}}]}];
    }
    if (name==='table') return [this.table(node)];
    const target=node.attribs.data;
    if (name==='object' && target) return [paragraph([{type:'text',text:target,marks:[{type:'link',attrs:{href:target}}]}])];
    return [{type:'asana-'+name}];
  }

  private table(node:Element):Node {
    const rows=node.children.filter(isElement).flatMap(child=>child.name==='tr'?[child]:
      child.children.filter(isElement).filter(row=>row.name==='tr'));
    return {type:'table',content:rows.map(row=>({type:'tableRow',content:row.children.filter(isElement)
      .filter(cell=>cell.name==='td' || cell.name==='th').map(cell=>{
        const content=this.blocks(cell.children);
        const colspan=positive(cell.attribs.colspan),rowspan=positive(cell.attribs.rowspan);
        return {type:cell.name==='th'?'tableHeader':'tableCell',...(colspan||rowspan)&&{attrs:{...colspan&&{colspan},...rowspan&&{rowspan}}},
          content:content.length?content:[paragraph([])]};
      })}))};
  }
}

export function convertAsanaText(html:string|null|undefined,plain:string|null|undefined,context:Context):SourceText & {people:SourcePerson[]} {
  if (!html) return {...convertAdf(plain??null,context),people:[]};
  const reader=new AsanaRichText(context.baseUrl);
  const root=parseDocument(html,{recognizeSelfClosing:true,lowerCaseTags:true,lowerCaseAttributeNames:true});
  const converted=convertAdf({type:'doc',version:1,content:reader.blocks(root.children)},context);
  return {...converted,people:[...reader.people.values()]};
}
