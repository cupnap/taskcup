import {checkDocument,clipCharacters,documentLimits,documentToText,emptyDocument,parseMarkup,plainTextDocument,type RichDocument} from '@taskcup/shared';
import type {SourceText} from '../project-source';

const forbiddenText=/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\p{Cs}]/gu;

export function githubText(markdown:string|null|undefined):SourceText {
  const source=(markdown??'').replace(forbiddenText,'�');
  if (!source.trim()) return {text:'',document:emptyDocument(),warnings:[],pairText:''};
  const parsed=parseMarkup(source,'markdown');
  if (parsed.ok) return {text:documentToText(parsed.document),document:parsed.document,warnings:[],pairText:source};
  const text=clipCharacters(source,documentLimits.maxText);
  const plain=plainTextDocument(text);
  const document:RichDocument=checkDocument(plain).ok?plain:{type:'doc',version:1,content:[{type:'codeBlock',content:[{type:'text',text}]}]};
  return {text,document,warnings:['document-limit'],pairText:source};
}

export function githubTitle(title:string) {
  const clean=title.replace(forbiddenText,'�').trim();
  return clipCharacters(clean,255) || '—';
}
