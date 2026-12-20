import {checkDocument,clipCharacters,documentLimits,documentToText,emptyDocument,markdownToDocument,plainTextDocument} from '@taskcup/shared';
import type {SourceText} from '../project-source';

const forbidden=/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\p{Cs}]/gu;

// Markdown whose files are named in the source's own way: `address` puts Taskcup addresses in their place and says what it could not map.
export function markdownText(raw:string|null|undefined,address:(url:string,picture:{alt:string}|undefined,warnings:Set<string>)=>string|{text:string}):SourceText {
  if (!raw) return {text:'',document:emptyDocument(),warnings:[]};
  const warnings=new Set<string>(),source=raw.replace(forbidden,'�');
  const checked=checkDocument(markdownToDocument(source,{pictureSizes:true,address:(url,picture)=>address(url,picture,warnings)}));
  if (checked.ok) return {text:documentToText(checked.document),document:checked.document,warnings:[...warnings]};
  return writtenText(source,[...warnings,'document-limit']);
}

// Text shown as it is written, for markup without a reader and for a document over the limits.
export function writtenText(source:string,warnings:string[]=[]):SourceText {
  const text=clipCharacters(source,documentLimits.maxText),plain=plainTextDocument(text);
  return {text,document:checkDocument(plain).ok?plain:{type:'doc',version:1,content:[{type:'codeBlock',content:[{type:'text',text}]}]},warnings};
}
