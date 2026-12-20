import {parseDocument} from 'htmlparser2';
import type {SourceMarkup} from './project-source';

// The words a reader sees in a text, found without the parsers that read the text into a document: a mistake of those cannot hide here.
// Only what a format never shows is left out, so words the document lost are missing from the text written back.
type Reading=(text:string)=>string;

const entityText=new Map<string,string>();
function entity(name:string) {
  let text=entityText.get(name);
  if (text===undefined) {
    const [node]=parseDocument(name).children;
    entityText.set(name,text=node?.type==='text'?node.data:name);
  }
  return text;
}
const entities=/&(?:#\d{1,7}|#x[\da-f]{1,6}|[a-z][a-z\d]{1,31});/giu,entityHere=/&(?:#\d{1,7}|#x[\da-f]{1,6}|[a-z][a-z\d]{1,31});/iuy;

// Tags and comments, read by their signs alone. A tag that never ends is text.
function withoutTags(html:string) {
  let shown='',at=0;
  while (at<html.length) {
    const open=html.indexOf('<',at);
    if (open<0) break;
    shown+=html.slice(at,open);
    if (html.startsWith('<!--',open)) {
      const end=html.indexOf('-->',open+4);
      at=end<0?html.length:end+3;
      continue;
    }
    if (!/[a-z/!?]/iu.test(html[open+1]??'')) {
      shown+='<';
      at=open+1;
      continue;
    }
    let end=open+1,quote='';
    for (;end<html.length && (quote || html[end]!=='>');end++) {
      const sign=html[end]!;
      if (quote) {if (sign===quote) quote='';}
      else if (sign==='"' || sign==="'") quote=sign;
    }
    if (end>=html.length) return shown+html.slice(open);
    const hidden=/^(?:style|script|title|template|head)\b/iu.exec(html.slice(open+1,open+10))?.[0];
    at=end+1;
    if (hidden) {
      const close=html.toLowerCase().indexOf('</'+hidden.toLowerCase(),at);
      at=close<0?html.length:close;
    }
    shown+=' ';
  }
  return shown+html.slice(at);
}
const html:Reading=text=>withoutTags(text).replace(entities,entity);

const fence=/^(?:[ \t>]|[-*+][ \t]|\d{1,9}[.)][ \t])*(`{3,}|~{3,})([^`]*)$/u;
// The address may stand on the line after the name, and the title on the next one, or over several lines without an empty one.
const definition=/^[ >]*\[((?:\\.|[^[\]\\\n]){1,999})\]:[ \t]*(?:\n[ \t>]*)?(?:<[^<>\n]*>|[^\s<]\S*)(?:(?:[ \t]+|[ \t]*\n[ \t>]*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^()\\])*\)))?[ \t]*(?=\n|$)/u;
const definitionLines=20,emptyLine=/^[ \t>]*$/u;
// A heading, the line under one and a rule: the text after them begins anew.
const ownLine=/^[ >]*(?:#{1,6}(?:\s.*)?|=+[ \t]*|-+[ \t]*|(?:[-*_][ \t]*){3,})$/u;
const listNumber=/^((?:[ \t>]|[-*+][ \t])*)\d{1,9}[.)](?=[ \t]|$)/u;
// An address in brackets with its title or the size of a picture, and the size some trackers write after a picture.
const address=/\]\(\s*(?:<[^<>\n]*>|[^\s()<>]*(?:\([^\s()<>]*\)[^\s()<>]*)*)(?:\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|=\d*(?:x\d*|%)?))?\s*\)(?:\{(?:\s*(?:width|height)\s*=\s*["']?[\d.]+(?:px|%|r?em)?["']?,?)+\s*\})?/yu;
const label=/\]\[((?:\\.|[^[\]\\\n]){1,999})\]/yu;
const labelled=(name:string)=>name.trim().replace(/\s+/gu,' ').toLowerCase();

// The run of backticks that ends the code begun by the run at this place.
function codeEnd(text:string,at:number,size:number) {
  const runs=/`+/gu;
  runs.lastIndex=at+size;
  for (let run=runs.exec(text);run;run=runs.exec(text)) if (run[0].length===size) return run.index;
}

function markdownInline(text:string,labels:ReadonlySet<string>) {
  let shown='';
  const pass=(pattern:RegExp,at:number)=>{
    pattern.lastIndex=at;
    return pattern.exec(text);
  };
  for (let at=0;at<text.length;) {
    const sign=text[at]!;
    if (sign==='\\' && /[!-/:-@[-`{-~]/u.test(text[at+1]??'')) {
      shown+=text[at+1];
      at+=2;
    } else if (sign==='`') {
      let size=1;
      while (text[at+size]==='`') size++;
      const end=codeEnd(text,at,size);
      shown+=' '+(end===undefined?'':text.slice(at+size,end)+' ');
      at=end===undefined?at+size:end+size;
    } else if (sign===']') {
      const name=pass(label,at),skipped=pass(address,at)?.[0] ?? (name && labels.has(labelled(name[1]!))?name[0]:sign);
      shown+=' ';
      at+=skipped.length;
    } else if (sign==='&') {
      const name=pass(entityHere,at)?.[0];
      shown+=name?entity(name):sign;
      at+=name?.length??1;
    } else {
      shown+=sign;
      at++;
    }
  }
  return shown;
}

// The link definition that starts at a line. It shows nothing, whatever lines it takes.
function defines(lines:readonly string[],index:number):{name:string;lines:number}|undefined {
  if (!/^[ >]*\[/u.test(lines[index]!)) return;
  const following=lines.slice(index,index+definitionLines),end=following.findIndex(line=>emptyLine.test(line));
  const found=definition.exec((end<0?following:following.slice(0,end)).join('\n'));
  return found?{name:found[1]!,lines:found[0].split('\n').length}:undefined;
}

function markdown(text:string) {
  const parts:{text:string;code?:true}[]=[],labels=new Set<string>();
  let open:{sign:string;size:number;quoted:boolean}|undefined;
  const lines=text.split(/\r\n?|\n/u);
  let skipped=0,paragraph=false,wasQuoted=false;
  for (const [index,line] of lines.entries()) {
    if (skipped-->0) continue;
    skipped=0;
    const quoted=/^ {0,3}>/u.test(line);
    if (open && open.quoted && !quoted) open=undefined;
    const marks=fence.exec(line)?.[1];
    if (open) {
      if (marks?.[0]===open.sign && marks.length>=open.size && !fence.exec(line)![2]!.trim()) open=undefined;
      else parts.push({text:line,code:true});
      continue;
    }
    if (marks) {
      open={sign:marks[0]!,size:marks.length,quoted};
      paragraph=false;
      continue;
    }
    const defined:ReturnType<typeof defines>=paragraph && !(quoted && !wasQuoted)?undefined:defines(lines,index);
    if (defined) {
      labels.add(labelled(defined.name));
      skipped=defined.lines-1;
    }
    paragraph=!defined && !emptyLine.test(line) && !ownLine.test(line);
    wasQuoted=quoted;
    const shown=defined?'':line.replace(listNumber,'$1'),last=parts.at(-1);
    if (last && !last.code && shown.trim()) last.text+='\n'+shown;
    else parts.push({text:shown});
  }
  return parts.map(part=>part.code?part.text:markdownInline(part.text,labels)).join('\n');
}

const signature=/^(?:h[1-6]|bq|bc|p|pre|table|fn\d+|notextile)(?:[<>=]|\([^)\n]*\)|\{[^}\n]*\}|\[[^\]\n]*\])*\.{1,2}(?=[ \t])/gmu;
const cellMark=/(?<=\|)(?:_|[<>=^~]|\\\d+|\/\d+|\([^)\n]*\)|\{[^}\n]*\})+\.(?=[ \t])/gu;
const textile:Reading=text=>html(text.replace(signature,' ').replace(cellMark,' ')
  .replace(/!(?:[<>=]|\([^)\n]*\)|\{[^}\n]*\})*[^\s!()]+(?:\([^)\n]*\))?!(?::\S+)?/gu,' ').replace(/(?<=":)\S+/gu,' '));

const readings:Partial<Record<SourceMarkup['markup'],Reading>>={markdown,'markdown-or-textile':markdown,html,asana:html,textile};

const words=(text:string)=>text.normalize('NFC').match(/[\p{L}\p{M}\p{N}]+/gu)??[];
function counted(list:readonly string[]) {
  const counts=new Map<string,number>();
  for (const word of list) counts.set(word,(counts.get(word)??0)+1);
  return counts;
}
function occurrences(text:string,word:string) {
  let count=0;
  for (let at=text.indexOf(word);at>=0;at=text.indexOf(word,at+1)) count++;
  return count;
}

// Every word and number of the source text must be shown by the text written back, as often as before. Formatting inside a word can
// split it in one of the two only, so such a word is looked for across the splits.
export function wordsLost(markup:SourceMarkup['markup'],source:string,copy:string) {
  const read=readings[markup];
  if (!read) return false;
  const had=words(read(source)),has=words(read(copy)),left=counted(has);
  const unmatched=[...counted(had)].filter(([word,count])=>(left.get(word)??0)<count);
  if (!unmatched.length) return false;
  const before=had.join(''),after=has.join('');
  return unmatched.some(([word])=>occurrences(after,word)<occurrences(before,word));
}
