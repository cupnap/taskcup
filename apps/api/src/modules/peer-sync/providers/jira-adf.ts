import {characterLength,checkDocument,clipCharacters,documentLimits,documentToText,emptyDocument,issueKeySchema,plainTextDocument,safeHref,
  type DocBlock,type RichDocument} from '@taskcup/shared';
import type {SourceRenderContext,SourceText} from '../project-source';
import {visibleName} from './source-people';

type Context=SourceRenderContext & {baseUrl:string};
type Fields=Record<string,unknown>;
type Node={type:string;attrs?:Fields;content?:Node[];text?:string;marks?:Fields[]};
const object=(value:unknown):Fields=>typeof value==='object' && value!==null && !Array.isArray(value)?value as Fields:{};
const string=(value:unknown)=>typeof value==='string'?value:'';
const label=(type:string)=>/^[a-zA-Z][a-zA-Z0-9_-]{0,40}$/u.test(type)?type:'unknown';
const mentionLabel=(attrs:Fields)=>visibleName(string(attrs.id)||'…',string(attrs.text).replace(/^@/u,''));
const para=(content:Node[]):Node=>({type:'paragraph',content});
const inlineText=(value:string):Node=>({type:'text',text:value});
const inlineParents=new Set(['paragraph','heading','taskItem','codeBlock']);
const nodes=new Map<string,string[]>([
  ['paragraph',[]],['heading',['level']],['orderedList',['order']],['bulletList',[]],['listItem',[]],
  ['blockquote',[]],['panel',['panelType']],['expand',['title']],['codeBlock',['language']],['rule',[]],
  ['table',['isNumberColumnEnabled','layout']],['tableRow',[]],['tableCell',['colspan','rowspan','background','colwidth']],
  ['tableHeader',['colspan','rowspan','background','colwidth']],['mediaSingle',['layout','width']],
  ['status',['text','color']],['date',['timestamp']],['hardBreak',[]],['taskList',['localId']],['taskItem',['localId','state']],
]);
const textBlocks=new Set(['paragraph','heading','codeBlock','listItem','taskItem','decisionItem','tableCell','tableHeader']);
const simpleMarks=new Set(['strong','em','underline','strike','code']);
const forbiddenText=/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\p{Cs}]/gu;

function pick(source:Fields,keys:string[]) {
  return Object.fromEntries(keys.filter(key=>source[key]!=null).map(key=>[key,source[key]]));
}

function linkTarget(raw:string,context:Context,card=false) {
  const safe=safeHref(raw);
  if (!safe) return;
  const site=new URL(context.baseUrl);
  const target=new URL(safe,site);
  const prefix=site.pathname.replace(/\/$/u,'')+'/browse/';
  if (target.origin===site.origin && target.pathname.startsWith(prefix)) {
    const key=target.pathname.slice(prefix.length);
    if (issueKeySchema.safeParse(key).success) {
      // A source key can belong to an entirely different local project.
      const sameProject=key.startsWith(context.projectKey+'-');
      const changedKey=sameProject && context.targetKey && context.targetKey!==context.projectKey;
      if (context.cardPath && (card || changedKey)) return {href:context.cardPath+key,display:key};
      if (sameProject) return {href:'/browse/'+key,display:key};
    }
  }
  const key=/\/browse\/([^/]+)$/.exec(target.pathname)?.[1];
  return {href:target.href,display:key && issueKeySchema.safeParse(key).success?key:raw};
}

function decisionLabel(state:unknown) {
  return state==='DECIDED' || state==='UNDECIDED'?'[Decision: '+state+']':'[Decision]';
}

function flattenedText(content:unknown,context:Context) {
  if (!Array.isArray(content)) return '';
  const stack=[content.values()];
  const chunks:{value:string;optional:boolean;separated:boolean}[]=[];
  let separated=false,length=0;
  const append=(text:string,optional=false)=>{
    if (!text) return;
    const value=text.replace(/\r\n?/g,'\n');
    chunks.push({value,optional,separated:separated && chunks.length>0});
    if (!optional) length+=characterLength(value);
    separated=false;
  };
  while (stack.length) {
    const next=stack.at(-1)!.next();
    if (next.done) {stack.pop();continue;}
    const node=object(next.value),attrs=object(node.attrs),type=string(node.type);
    if (textBlocks.has(type)) separated=true;
    if (type==='decisionItem') append(decisionLabel(attrs.state)+' ',true);
    if (type==='inlineCard' || type==='blockCard') {
      append(linkTarget(string(attrs.url)||string(object(attrs.data).url),context)?.display??'…');
    } else if (type==='mention') append('@'+mentionLabel(attrs));
    else if (type==='media' || type==='mediaInline') append(string(attrs.alt)||string(attrs.id)||'…');
    else if (type==='hardBreak') append('\n');
    else if (type==='text' || !Array.isArray(node.content))
      append(string(node.text)||string(attrs.text)||string(attrs.shortName)||string(attrs.title));
    if (Array.isArray(node.content)) stack.push(node.content.values());
  }
  // Prefer authored text over layout separators when the format exceeds the node budget.
  let room=documentLimits.maxText-length;
  return chunks.map(({value,optional,separated})=>{
    if (optional) {
      const size=characterLength(value);
      if (size>room) return '';
      room-=size;
    }
    if (!separated || room<=0) return value;
    room--;
    return '\n'+value;
  }).join('');
}

class AdfReader {
  readonly warnings=new Set<string>();
  readonly mentions=new Map<string,string>();
  readonly media=new Map<string,string>();
  private remaining:number=documentLimits.maxNodes;
  structureLimited=false;
  constructor(private readonly context:Context) {}

  private marks(input:unknown) {
    const output:Fields[]=[];
    for (const raw of Array.isArray(input)?input.slice(0,32):[]) {
      const {type,attrs}=object(raw);
      const fields=object(attrs);
      if (type==='link') {
        const target=linkTarget(string(fields.href),this.context);
        if (target) output.push({type,attrs:{href:target.href,...pick(fields,['title'])}});
        else this.warnings.add('unsafe-link');
      } else if (simpleMarks.has(string(type))) output.push({type});
      else if (type==='subsup') output.push({type,attrs:pick(fields,['type'])});
      else if (type==='textColor' || type==='backgroundColor') output.push({type,attrs:pick(fields,['color'])});
      else this.warnings.add('unknown-mark:'+label(string(type)));
    }
    return output;
  }

  private mediaNode(type:string,attrs:Fields):Node {
    const source=string(attrs.id);
    const id=this.context.attachments?.get(source);
    if (id && attrs.type==='file') {
      this.media.set(id,string(attrs.alt)||source);
      return {type,attrs:{type:'file',id,...type==='media' && pick(attrs,['alt','width','height'])}};
    }
    this.warnings.add('unmapped-attachment');
    return inlineText(string(attrs.alt)||source||'…');
  }

  children(content:unknown,parent:string,depth:number):Node[] {
    const result:Node[]=[];
    if (Array.isArray(content)) for (const child of content) {
      if (this.remaining<=0) {this.structureLimited=true;break;}
      result.push(...this.read(child,parent,depth+1));
    }
    return result;
  }

  private read(raw:unknown,parent:string,depth:number):Node[] {
    if (--this.remaining<0 || depth>documentLimits.maxDepth) {
      this.structureLimited=true;
      return [];
    }
    const node=object(raw),attrs=object(node.attrs),type=string(node.type);
    if (type==='text') {
      const marks=this.marks(node.marks);
      return [{...inlineText(string(node.text).replace(forbiddenText,'�')),...marks.length>0&&{marks}}];
    }
    if (type==='inlineCard' || type==='blockCard') {
      const data=object(attrs.data);
      const href=string(attrs.url)||string(data.url);
      const target=linkTarget(href,this.context,true);
      const card=inlineText(target?.display||'…');
      if (target) card.marks=[{type:'link',attrs:{href:target.href}}];
      else this.warnings.add('unsupported-card');
      return type==='blockCard'?[para([card])]:[card];
    }
    if (type==='mention') {
      const source=string(attrs.id),id=this.context.people?.get(source);
      const name=mentionLabel(attrs);
      if (id) {
        this.mentions.set(id,name);
        return [{type,attrs:{id}}];
      }
      this.warnings.add('unmapped-mention');
      return [inlineText('@'+name)];
    }
    if (type==='emoji') {
      const name=string(attrs.shortName),glyph=string(attrs.text);
      if (/^:[a-z0-9_+-]{1,64}:$/u.test(name))
        return [{type,attrs:{shortName:name,...glyph && glyph!==name && {text:glyph}}}];
      return [inlineText(glyph||name)];
    }
    if (type==='media' || type==='mediaInline') {
      const result=[this.mediaNode(type,attrs)];
      for (const mark of this.marks(node.marks)) {
        const href=string(object(mark.attrs).href);
        if (mark.type==='link' && href) {
          const prefix=this.context.cardPath && href.startsWith(this.context.cardPath)?this.context.cardPath:'/browse/';
          const key=href.startsWith(prefix)?href.slice(prefix.length):href;
          result.push({...inlineText(key),marks:[mark]});
        } else this.warnings.add('unsupported-media-mark:'+label(string(mark.type)));
      }
      return result;
    }
    if (type==='mediaSingle' || type==='mediaGroup') {
      const values=this.children(node.content,type,depth);
      return values.map(item=>item.type==='media'?
        {type:'mediaSingle',...type==='mediaSingle' && {attrs:pick(attrs,['layout','width'])},content:[item]}:para([item]));
    }
    if (type==='decisionList' || type==='layoutSection' || type==='layoutColumn')
      return this.children(node.content,parent,depth);
    if (type==='decisionItem') {
      const marker=para([{type:'status',attrs:{text:decisionLabel(attrs.state),color:attrs.state==='DECIDED'?'green':'neutral'}}]);
      return [marker,para(this.children(node.content,'paragraph',depth))];
    }
    const keys=nodes.get(type);
    if (!keys) {
      this.warnings.add('unknown-node:'+label(type));
      const children=this.children(node.content,parent,depth);
      if (children.length) return children;
      const fallback=inlineText(string(node.text)||string(attrs.text)||string(attrs.title)||'['+label(type)+']');
      return inlineParents.has(parent)?[fallback]:[para([fallback])];
    }
    const fields=pick(attrs,keys);
    if (type==='table' && !['default','wide','full-width'].includes(string(fields.layout))) delete fields.layout;
    const content=this.children(node.content,type,depth);
    return [{type,...Object.keys(fields).length>0 && {attrs:fields},...content.length>0 && {content}}];
  }

  plain(node:Node):string {
    const attrs=node.attrs??{};
    if (node.type==='mention') return '@'+(this.mentions.get(string(attrs.id))??'…');
    if (node.type==='mediaInline' || node.type==='media') return this.media.get(string(attrs.id))??'';
    if (node.type==='hardBreak') return '\n';
    return node.text??(node.content?.map(child=>this.plain(child)).join(inlineParents.has(node.type)?'':'\n')
      ||string(attrs.text)||string(attrs.shortName)||string(attrs.title));
  }
}

export function convertAdf(raw:unknown,context:Context):SourceText {
  if (raw==null) return {text:'',document:emptyDocument(),warnings:[]};
  const reader=new AdfReader(context);
  const source=typeof raw==='string'?plainTextDocument(raw):object(raw);
  const content:DocBlock[]=[];
  if (source.type!=='doc' || source.version!==1 || !Array.isArray(source.content)) reader.warnings.add('invalid-document');
  // Validate blocks independently so a new provider node cannot flatten unrelated paragraphs or tables.
  for (const node of reader.children(source.content,'doc',0)) {
    const checked=checkDocument({type:'doc',version:1,content:[node]});
    if (checked.ok) content.push(...checked.document.content);
    else {
      reader.warnings.add(checked.problem.limit?'document-limit':'unsupported-format:'+label(node.type));
      content.push(...plainTextDocument(reader.plain(node).replace(forbiddenText,'�')).content);
    }
  }
  const combined:RichDocument={type:'doc',version:1,content};
  const render={mentionName:(id:string)=>reader.mentions.get(id),media:(id:string)=>({name:reader.media.get(id)??''})};
  const checked=checkDocument(combined);
  if (checked.ok && !reader.structureLimited)
    return {text:documentToText(checked.document,render),document:checked.document,warnings:[...reader.warnings]};
  reader.warnings.add('document-limit');
  const text=clipCharacters(flattenedText(source.content,context).replace(forbiddenText,'�'),documentLimits.maxText);
  const plain=plainTextDocument(text);
  // A list of short lines may exceed the node limit even after the text fits.
  const fallback:RichDocument=checkDocument(plain).ok?plain:{type:'doc',version:1,
    content:[{type:'codeBlock',content:[{type:'text',text}]}]};
  return {text,document:fallback,warnings:[...reader.warnings]};
}
