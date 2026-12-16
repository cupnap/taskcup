import {checkDocument,clipCharacters,documentLimits,documentToText,emptyDocument,markdownToDocument,plainTextDocument} from '@taskcup/shared';
import type {SourceRenderContext,SourceText} from '../project-source';

const forbidden=/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\p{Cs}]/gu;
// YouTrack Markdown embeds issue files by name and may append size attributes in braces.
const image=/!\[([^\]\n]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"\n]*")?\s*\)(?:\{[^}\n]*\})?/gu;
const external=/^(?:[a-z][a-z0-9+.-]*:|\/|#)/iu;

function fileName(target:string) {
  try {return decodeURIComponent(target);} catch {return target;}
}

export function youtrackText(raw:string|null|undefined,context:Pick<SourceRenderContext,'attachments'|'projectKey'>):SourceText {
  if (!raw) return {text:'',document:emptyDocument(),warnings:[]};
  const warnings=new Set<string>();
  const source=raw.replace(forbidden,'�').replace(image,(match,alt:string,target:string)=>{
    if (external.test(target)) return match;
    const name=fileName(target);
    const local=context.attachments?.get(name);
    if (local) return '!['+alt+'](/api/issues/'+context.projectKey+'-1/attachments/'+local+')';
    warnings.add('unmapped-attachment');
    return alt.trim()||name;
  });
  const checked=checkDocument(markdownToDocument(source));
  if (checked.ok) return {text:documentToText(checked.document),document:checked.document,warnings:[...warnings]};
  warnings.add('document-limit');
  const text=clipCharacters(source,documentLimits.maxText);
  const plain=plainTextDocument(text);
  return {text,document:checkDocument(plain).ok?plain:{type:'doc',version:1,content:[{type:'codeBlock',content:[{type:'text',text}]}]},warnings:[...warnings]};
}

// Text written before the switch to Markdown keeps YouTrack Wiki markup, which has no reader here:
// it is kept as written rather than misread as Markdown.
export function youtrackWikiText(raw:string|null|undefined):SourceText {
  if (!raw) return {text:'',document:emptyDocument(),warnings:[]};
  const source=raw.replace(forbidden,'�');
  const text=clipCharacters(source,documentLimits.maxText);
  const plain=plainTextDocument(text);
  return {text,document:checkDocument(plain).ok?plain:{type:'doc',version:1,content:[{type:'codeBlock',content:[{type:'text',text}]}]},
    warnings:text===source?[]:['document-limit']};
}

export function youtrackMarkup(raw:string|null|undefined,usesMarkdown:boolean|null|undefined,context:Pick<SourceRenderContext,'attachments'|'projectKey'>) {
  return usesMarkdown===false?youtrackWikiText(raw):youtrackText(raw,context);
}
