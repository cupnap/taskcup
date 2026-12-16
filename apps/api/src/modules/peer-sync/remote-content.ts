import {randomBytes} from 'node:crypto';
import {characterLength,checkDocument,documentLimits,documentToMarkdown,documentToText,markdownToDocument,type DocNode} from '@taskcup/shared';
import {RemoteRejected} from './remote-responses';

const blockTypes=new Set(['paragraph','heading','blockquote','codeBlock','listItem']);

export function readDescription(value:unknown):string {
  const document=checkDocument(value);
  if (document.ok) {
    const markdown=documentToMarkdown(document.document);
    return characterLength(markdown)<=documentLimits.maxText?markdown:documentToText(document.document);
  }
  let length=0;
  const append=(text:string)=>{
    length+=text.length;
    if (length>2*(documentLimits.maxText+1)) throw new RemoteRejected('Peer text exceeds supported size');
    return text;
  };
  function plain(node:unknown,depth=0):string {
    if (depth>24 || typeof node!=='object' || node===null || !('type' in node)) return '';
    if ('text' in node && typeof node.text==='string') return append(node.text);
    if (node.type==='hardBreak') return append('\n');
    const inner='content' in node && Array.isArray(node.content)
      ? node.content.map(child=>plain(child,depth+1)).join('') : '';
    return typeof node.type==='string' && blockTypes.has(node.type) ? inner+append('\n') : inner;
  }
  const text=typeof value==='string'?value:plain(value).replace(/\n$/u,'');
  if (characterLength(text)>documentLimits.maxText || /[\0\p{Cs}]/u.test(text)) throw new RemoteRejected('Peer text exceeds supported size');
  return text;
}

export function adf(text:string) {
  const document=markdownToDocument(text);
  if (portableDocument(document)) return document;
  const content=text.split('\n').map(line=>({type:'paragraph',content:line?[{type:'text',text:line}]:[]}));
  return {type:'doc',version:1,content};
}

function portableDocument(node:DocNode):boolean {
  if (['mention','media','mediaInline','mediaSingle','taskItem','taskList'].includes(node.type)) return false;
  return !('content' in node) || !node.content || node.content.every(portableDocument);
}

export function multipart(filename:string,bytes:Buffer) {
  const name=filename.replace(/["\\\u0000-\u001f\u007f]/gu,'_');
  const boundary='taskcup-'+randomBytes(16).toString('hex');
  const header=`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`;
  return {body:Buffer.concat([Buffer.from(header),bytes,Buffer.from(`\r\n--${boundary}--\r\n`)]),
    headers:{'content-type':'multipart/form-data; boundary='+boundary}};
}
