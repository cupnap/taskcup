import {checkDocument,clipCharacters,documentLimits,documentToText,emptyDocument,looksLikeWiki,parseMarkup,plainTextDocument,type RichDocument} from '@taskcup/shared';
import type {SourceText} from '../project-source';

const forbidden=/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\p{Cs}]/gu;
// https://www.redmine.org/projects/redmine/wiki/RedmineTextFormattingTextile#Images and the CommonMark image both embed
// a file attached to the issue by its name.
const textileImage=/!([<>=]*)(?:\{[^}\n]*\})?([^\s!()]+)(?:\([^)\n]*\))?!/gu;
const markdownImage=/!\[([^\]\n]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"\n]*")?\s*\)/gu;

// Files are the names of the issue's readable attachments; attachments maps the names already transferred to local files.
export type RedmineEmbedding={projectKey:string;files:ReadonlySet<string>;attachments?:ReadonlyMap<string,string>};

function fileName(target:string) {
  try {return decodeURIComponent(target);} catch {return target;}
}

function embed(source:string,embedding:RedmineEmbedding|undefined,wiki:boolean) {
  const warnings=new Set<string>();
  if (!embedding?.files.size) return {source,warnings};
  const replace=(match:string,alt:string,target:string)=>{
    const name=fileName(target);
    if (!embedding.files.has(name)) return match;
    const local=embedding.attachments?.get(name);
    if (!local) {warnings.add('unmapped-attachment');return match;}
    return wiki?'!'+local+'!':'!['+alt+'](/api/issues/'+embedding.projectKey+'-1/attachments/'+local+')';
  };
  const result=source.replace(markdownImage,(match,alt:string,target:string)=>replace(match,alt,target))
    .replace(textileImage,(match,_align:string,target:string)=>replace(match,'',target));
  return {source:result,warnings};
}

// Redmine stores the raw Textile or CommonMark source. The site setting is not exposed through the
// REST API, so the shared reader detects Textile through its wiki signals and reads the rest as Markdown.
export function redmineText(raw:string|null|undefined,embedding?:RedmineEmbedding):SourceText {
  const original=(raw??'').replace(/\r\n?/gu,'\n').replace(forbidden,'�');
  if (!original.trim()) return {text:'',document:emptyDocument(),warnings:[],pairText:''};
  const wiki=looksLikeWiki(original);
  const {source,warnings}=embed(original,embedding,wiki);
  const parsed=parseMarkup(source,wiki?'wiki':'markdown');
  if (parsed.ok) return {text:documentToText(parsed.document),document:parsed.document,warnings:[...warnings],pairText:original};
  const text=clipCharacters(original,documentLimits.maxText);
  const plain=plainTextDocument(text);
  const document:RichDocument=checkDocument(plain).ok?plain:{type:'doc',version:1,content:[{type:'codeBlock',content:[{type:'text',text}]}]};
  return {text,document,warnings:[...warnings,'document-limit'],pairText:original};
}
