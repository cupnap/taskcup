import {checkDocument,clipCharacters,documentLimits,documentToText,emptyDocument,issueKeySchema,markdownToDocument,plainTextDocument,
  type RichDocument} from '@taskcup/shared';
import type {SourceText} from '../project-source';
import {replaceUploads} from './linear-uploads';

// files maps the address of an uploaded file to the Taskcup attachment already transferred for issueKey.
export type LinearTextContext={projectKey:string;baseUrl:string;isUpload:(url:string)=>boolean;issueKey?:string;files?:ReadonlyMap<string,string>;
  targetKey?:string;cardPath?:string};
type Node={type:string;attrs?:Record<string,unknown>;content?:Node[];text?:string;marks?:{type:string;attrs?:Record<string,unknown>}[]};
const forbiddenText=/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\p{Cs}]/gu;

// A Linear issue URL has the form https://linear.app/<workspace>/issue/<KEY>/<slug>.
function issueHref(href:string,context:LinearTextContext) {
  let target:URL,site:URL;
  try {target=new URL(href);site=new URL(context.baseUrl);} catch {return href;}
  const prefix=site.pathname.replace(/\/$/u,'')+'/issue/';
  if (target.origin!==site.origin || !target.pathname.startsWith(prefix)) return href;
  const key=target.pathname.slice(prefix.length).split('/')[0]!;
  if (!key.startsWith(context.projectKey+'-') || !issueKeySchema.safeParse(key).success) return href;
  // Under another Taskcup key the source key names an issue of another project: the transfer card opens the right one.
  return context.cardPath && context.targetKey && context.targetKey!==context.projectKey?context.cardPath+key:'/browse/'+key;
}

// The address of an issue may end with its name, which opens nothing else.
export function linearAddress(baseUrl:string) {
  const issue=baseUrl.replace(/\/?$/u,'/issue/');
  return (href:string)=>href.startsWith(issue)?issue+href.slice(issue.length).replace(/^([^/?#]+)\/[^/?#]*/u,'$1'):href;
}

const attrText=(value:unknown)=>typeof value==='string' || typeof value==='number'?String(value):'';

class Rewriter {
  readonly warnings=new Set<string>();
  constructor(private readonly context:LinearTextContext,private readonly files:ReadonlySet<string>) {}

  // Markdown from the source never addresses local people, and files only through the uploads it embeds itself.
  nodes(content:Node[]|undefined):Node[]|undefined {
    return content?.map(node=>this.node(node));
  }

  private own(node:Node):boolean {
    if (node.type==='media') return this.files.has(attrText(node.attrs?.id));
    return node.type==='mediaSingle' && Boolean(node.content?.length) && node.content!.every(child=>this.own(child));
  }

  private node(node:Node):Node {
    if (this.own(node)) return node;
    if (node.type==='mention') return {type:'text',text:'@'+attrText(node.attrs?.id)};
    if (node.type==='media' || node.type==='mediaInline') return {type:'text',text:attrText(node.attrs?.alt)||'…'};
    if (node.type==='mediaSingle') return {type:'paragraph',content:this.nodes(node.content)};
    const marks=node.marks?.map(mark=>{
      if (mark.type!=='link' || typeof mark.attrs?.href!=='string') return mark;
      if (this.context.isUpload(mark.attrs.href)) this.warnings.add('unmapped-attachment');
      return {...mark,attrs:{...mark.attrs,href:issueHref(mark.attrs.href,this.context)}};
    });
    return {...node,...marks&&{marks},...node.content&&{content:this.nodes(node.content)}};
  }
}

export function linearText(markdown:string|null|undefined,context:LinearTextContext):SourceText {
  if (!markdown) return {text:'',document:emptyDocument(),warnings:[]};
  const files=new Set<string>();
  const source=replaceUploads(markdown.replace(/\r\n?/gu,'\n').replace(forbiddenText,'�'),context.isUpload,(reference,url)=>{
    const local=context.issueKey?context.files?.get(reference):undefined;
    if (!local) return url;
    files.add(local.toLowerCase());
    return '/api/issues/'+context.issueKey!+'/attachments/'+local;
  });
  const rewriter=new Rewriter(context,files);
  const parsed=markdownToDocument(source);
  const checked=checkDocument({...parsed,content:rewriter.nodes(parsed.content as Node[])});
  if (checked.ok) return {text:documentToText(checked.document),document:checked.document,warnings:[...rewriter.warnings]};
  const text=clipCharacters(source,documentLimits.maxText);
  const plain=plainTextDocument(text);
  const document:RichDocument=checkDocument(plain).ok?plain:{type:'doc',version:1,content:[{type:'codeBlock',content:[{type:'text',text}]}]};
  return {text,document,warnings:[...rewriter.warnings,'document-limit']};
}
