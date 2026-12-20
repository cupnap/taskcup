import {checkDocument,clipCharacters,documentLimits,documentToText,emptyDocument,looksLikeWiki,parseMarkup,plainTextDocument,type RichDocument} from '@taskcup/shared';
import type {SourceText} from '../project-source';

const forbidden=/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\p{Cs}]/gu;
// https://www.redmine.org/projects/redmine/wiki/RedmineTextFormattingTextile#Images and the CommonMark image both embed
// a file attached to the issue by its name.
const textileImage=/!([<>=]*)(?:\{[^}\n]*\})?([^\s!()]+)(?:\(([^)\n]*)\))?!/gu;
const markdownImage=/!\[([^\]\n]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"\n]*")?\s*\)/gu;

export type RedmineFormat='textile'|'markdown';
// Signals the two formats do not share: Textile links, pictures, block signatures and @code@, against Markdown links, fences, headings and
// the dashes under the head of a table.
const textileSignals=[/"[^"\n]+":(?:https?:\/\/|\/)\S/u,/^[ \t]*(?:h[1-6]|bq|bc|pre|p)\.[ \t]+\S/mu,/(?:^|\s)@[^@\s][^@\n]*@(?=\s|$)/u,/<pre>/u,/(?:^|\s)![^\s!()]+\.[a-z]{2,5}(?:\([^)\n]*\))?!/imu,/^[ \t]*-{4,}[ \t]*$/mu];
const markdownSignals=[/\[[^\]\n]*\]\([^)\s]+\)/u,/^[ \t]{0,3}(?:```|~~~)/mu,/^[ \t]{0,3}#{1,6}[ \t]+\S/mu,/\*\*[^*\n]+\*\*/u,/^[ \t]{0,3}>[ \t]/mu,
  /^[ \t]*(?:\|[ \t]*)?:?-+:?[ \t]*\|(?:[ \t]*:?-+:?[ \t]*\|)*(?:[ \t]*:?-+:?)?[ \t]*$/mu];

const textileBlock=/^[ \t]*(?:h[1-6]|bq)\.[ \t]+\S/mu,numbered=/^[ \t]*#[ \t]/gmu;

// Next to a Textile heading or quote a line that starts with one # is an item of a numbered list, not a Markdown heading.
export function redmineFormat(raw:string|null|undefined):RedmineFormat|undefined {
  if (!raw?.trim()) return;
  const text=textileBlock.test(raw)?raw.replace(numbered,'* '):raw;
  const count=(signals:RegExp[])=>signals.filter(signal=>signal.test(text)).length;
  const textile=count(textileSignals)+(looksLikeWiki(text)?1:0),markdown=count(markdownSignals);
  return textile>markdown?'textile':markdown>textile?'markdown':undefined;
}

// Files are the names of the issue's readable attachments; attachments maps the names already transferred to local files.
export type RedmineEmbedding={projectKey:string;files:ReadonlySet<string>;attachments?:ReadonlyMap<string,string>};

type Node={type:string;attrs?:Record<string,unknown>;content?:Node[]};
function fileName(target:string) {
  try {return decodeURIComponent(target);} catch {return target;}
}

function embed(source:string,embedding:RedmineEmbedding|undefined,wiki:boolean) {
  const warnings=new Set<string>(),titles=new Map<string,string[]>();
  if (!embedding?.files.size) return {source,warnings,titles};
  const replace=(match:string,alt:string,target:string)=>{
    const name=fileName(target);
    if (!embedding.files.has(name)) return match;
    const local=embedding.attachments?.get(name);
    if (!local) {warnings.add('unmapped-attachment');return match;}
    if (wiki) titles.set(local.toLowerCase(),[...titles.get(local.toLowerCase())??[],alt]);
    return wiki?'!'+local+'!':'!['+alt+'](/api/issues/'+embedding.projectKey+'-1/attachments/'+local+')';
  };
  const result=source.replace(markdownImage,(match,alt:string,target:string)=>replace(match,alt,target))
    .replace(textileImage,(match,_align:string,target:string,title?:string)=>replace(match,title??'',target));
  return {source:result,warnings,titles};
}

function* pictures(nodes:readonly Node[]|undefined):Generator<Node> {
  for (const node of nodes??[]) {
    if (node.type==='media' || node.type==='mediaInline') yield node;
    yield* pictures(node.content);
  }
}

// The shared reader of Textile has no place for the title of a picture, so the pictures of a file take theirs in the order of the text.
// One named in code as well shows fewer pictures than titles, which then belong to nobody. A picture inside a line cannot have a title.
function entitle(document:RichDocument,titles:ReadonlyMap<string,string[]>) {
  const shown=[...pictures(document.content as Node[])];
  for (const [id,names] of titles) {
    const own=shown.filter(node=>node.attrs?.id===id);
    if (own.length===names.length) own.forEach((node,index)=>{
      const alt=clipCharacters(names[index]!.trim(),255);
      if (alt && node.type==='media') node.attrs={...node.attrs,alt};
    });
  }
}

// Redmine stores the raw Textile or CommonMark source. The site setting is not exposed through the
// REST API, so the shared reader detects Textile through its wiki signals and reads the rest as Markdown.
export function redmineText(raw:string|null|undefined,embedding?:RedmineEmbedding):SourceText {
  const original=(raw??'').replace(/\r\n?/gu,'\n').replace(forbidden,'�');
  if (!original.trim()) return {text:'',document:emptyDocument(),warnings:[],pairText:''};
  const wiki=looksLikeWiki(original) || textileBlock.test(original) && redmineFormat(original)==='textile';
  const {source,warnings,titles}=embed(original,embedding,wiki);
  const parsed=parseMarkup(source,wiki?'wiki':'markdown');
  if (parsed.ok) {
    entitle(parsed.document,titles);
    return {text:documentToText(parsed.document),document:parsed.document,warnings:[...warnings],pairText:original};
  }
  const text=clipCharacters(original,documentLimits.maxText);
  const plain=plainTextDocument(text);
  const document:RichDocument=checkDocument(plain).ok?plain:{type:'doc',version:1,content:[{type:'codeBlock',content:[{type:'text',text}]}]};
  return {text,document,warnings:[...warnings,'document-limit'],pairText:original};
}
