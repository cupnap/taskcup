import {documentToText,documentVersion,safeHref,type DocBlock,type DocInline,type DocListItem,type DocMark,type DocTableCell,type DocTaskList,type DocText,
  type RichDocument} from '@taskcup/shared';

// https://www.redmine.org/projects/redmine/wiki/RedmineTextFormattingTextile: phrase modifiers need a word boundary
// outside and no space inside; the bracketed form [*text*] works inside words.
const wrappers:Partial<Record<DocMark['type'],string>>={strong:'*',em:'_',underline:'+',strike:'-'};
const modifiers=new Set(['*','_','+','-','^','~','@','%','!']);
const blockStart=/^(?:h[1-6]|bq|p|pre|bc|fn\d+|table|notextile)(?:[<>=()[\]{}]|\.)|^[*#]+\s|^\|/u;
const alnum=/[\p{L}\p{N}]/u;
const space=/\s/u;

const entity=(char:string)=>'&#'+String(char.codePointAt(0))+';';
const isAlnum=(char:string|undefined)=>!!char && alnum.test(char);
const isSpace=(char:string|undefined)=>!char || space.test(char);

function escapeText(text:string,before='',after='') {
  const chars=Array.from(text);
  return chars.map((char,index)=>{
    const previous=index?chars[index-1]:before,next=index+1<chars.length?chars[index+1]:after;
    if (char==='"') return entity(char);
    if (char==='[') return next && (next==='[' || next==='"' || modifiers.has(next))?entity(char):char;
    if (!modifiers.has(char)) return char;
    const opens=!isAlnum(previous) && !isSpace(next);
    const closes=!isSpace(previous) && !isAlnum(next);
    return opens || closes?entity(char):char;
  }).join('');
}

function escapeLines(text:string) {
  return text.split('\n').map(line=>{
    const lead=/^\s*/u.exec(line)![0];
    const rest=line.slice(lead.length);
    return blockStart.test(rest)?lead+entity(rest[0]!)+rest.slice(1):line;
  }).join('\n');
}

const firstChar=(node:DocInline|undefined)=>node?.type==='text'?node.text[0]:node?.type==='hardBreak'?'\n':node?' ':'';
const fallback=(node:DocInline)=>documentToText({type:'doc',version:documentVersion,content:[{type:'paragraph',content:[node]}]});

function wrap(content:string,mark:DocMark):string {
  if (mark.type==='subsup') return (mark.attrs.type==='sup'?'^':'~')+content+(mark.attrs.type==='sup'?'^':'~');
  const token=wrappers[mark.type];
  return token?token+content+token:content;
}

function textNode(node:DocText,before:string,after:string) {
  const [,lead,core,trail]=/^(\s*)([\s\S]*?)(\s*)$/u.exec(node.text)!;
  const link=node.marks?.find(mark=>mark.type==='link');
  const styles=(node.marks??[]).filter(mark=>mark.type==='code' || mark.type==='subsup' || wrappers[mark.type]);
  if (!core || !link && !styles.length) return escapeText(node.text,before,after);
  if (link && !styles.length && (core===link.attrs.href || safeHref(core)===link.attrs.href)) return node.text;
  let inner=styles.some(mark=>mark.type==='code')?(core.includes('@')?'<code>'+core+'</code>':'@'+core+'@')
    :styles.reduce((content,mark)=>wrap(content,mark),escapeText(core));
  if (link) inner='"'+inner+'":'+link.attrs.href;
  const previous=(lead || before).slice(-1),next=(trail || after)[0];
  const bounded=!isAlnum(previous) && (link?isSpace(next):!isAlnum(next));
  return lead+(bounded?inner:'['+inner+']')+trail;
}

// A document keeps Textile it has no place for as the text it was typed as, and escaped like any other text a link, inline code or the
// head of a table would stop working in Redmine.
const at=entity('@'),emphasis=entity('_');
const typedLink=/&#34;([^"\n|]{1,1000}?)&#34;(?=:(?:https?:\/\/|mailto:))/gu,inlineCode=/&#64;([^@\n]{1,1000}?)&#64;/gu;
const plain=(text:string)=>text.replace(/&#(\d{2,3});/gu,(_whole,code:string)=>String.fromCodePoint(Number(code)));
function typed(text:string) {
  const shown=text.replace(typedLink,'"$1"').replace(inlineCode,(_whole,code:string)=>'@'+plain(code)+'@');
  // One such sign alone opens nothing but the name of a person.
  return shown.split(at).length===2 && !shown.includes('@')?shown.replace(at,'@'):shown;
}

function inline(content:readonly DocInline[]|undefined) {
  let output='';
  for (const [index,node] of (content??[]).entries()) {
    if (node.type==='hardBreak') output+='\n';
    else if (node.type==='text') output+=textNode(node,output.slice(-1),firstChar(content![index+1])??'');
    else output+=escapeText(fallback(node),output.slice(-1),firstChar(content![index+1])??'');
  }
  return typed(output);
}

const flat=(text:string)=>text.replace(/\s*\n\s*/gu,' ').trim();

function blockText(block:DocBlock):string {
  if (block.type==='paragraph' || block.type==='heading') return flat(inline(block.content));
  if (block.type==='codeBlock') return escapeText(flat(block.content?.map(node=>node.text).join('')??''));
  return escapeText(flat(documentToText({type:'doc',version:documentVersion,content:[block]})));
}

function list(items:readonly (DocListItem|DocTaskList['content'][number])[],prefix:string):string[] {
  return items.flatMap(item=>{
    if (item.type==='taskList') return list(item.content,prefix+'*');
    if (item.type==='taskItem') return [prefix+' '+(item.attrs.state==='DONE'?'[x] ':'[ ] ')+flat(inline(item.content))];
    const [head,...rest]=item.content;
    const own=head && head.type!=='bulletList' && head.type!=='orderedList' && head.type!=='taskList'?blockText(head):'';
    const nested=(head && own===''?item.content:rest).flatMap(block=>block.type==='bulletList'?list(block.content,prefix+'*')
      :block.type==='orderedList'?list(block.content,prefix+'#'):block.type==='taskList'?list(block.content,prefix+'*'):[]);
    const extra=rest.filter(block=>block.type!=='bulletList' && block.type!=='orderedList' && block.type!=='taskList').map(blockText);
    return [prefix+' '+[own,...extra].filter(Boolean).join(' '),...nested];
  });
}

function cell(entry:DocTableCell) {
  const span=(entry.attrs?.colspan??1)>1?'\\'+String(entry.attrs!.colspan):'';
  const rows=(entry.attrs?.rowspan??1)>1?'/'+String(entry.attrs!.rowspan):'';
  const modifier=(entry.type==='tableHeader'?'_':'')+span+rows;
  const text=entry.content.map(blockText).filter(Boolean).join(' ').replaceAll('|',entity('|'));
  return '|'+(modifier?modifier+'. ':'')+(text.startsWith(emphasis+'. ')?'_'+text.slice(emphasis.length):text);
}

// Code between <pre> tags is shown as it is, over as many paragraphs as it was read into.
function typedPreformatted(blocks:{text:string;typed?:true}[]) {
  let open=false;
  return blocks.map(({text,typed:own})=>{
    if (!own) return text;
    return text.split(/(?=<\/?pre\b)/giu).map(part=>{
      open=/^<pre\b/iu.test(part) || open && !/^<\/pre\b/iu.test(part);
      return open?plain(part):part;
    }).join('');
  });
}

// The address an embedded file has in the source, such as an attachment name; a file without one keeps its alt text.
type Media=(id:string)=>string|undefined;

function blockTexts(block:Exclude<DocBlock,{type:'paragraph'}>,media:Media):string[] {
  switch (block.type) {
    case 'heading': return ['h'+String(block.attrs.level)+'. '+flat(inline(block.content))];
    case 'bulletList': return [list(block.content,'*').join('\n')];
    case 'orderedList': return [list(block.content,'#').join('\n')];
    case 'taskList': return [list(block.content,'*').join('\n')];
    case 'blockquote': return block.content.map(blockText).filter(Boolean).map(text=>'bq. '+text);
    case 'codeBlock': {
      const code=(block.content?.map(node=>node.text).join('')??'').replaceAll('</pre>','&lt;/pre&gt;');
      const language=block.attrs?.language;
      return [language?'<pre><code class="'+language+'">'+code+'</code></pre>':'<pre>'+code+'</pre>'];
    }
    case 'rule': return ['----'];
    case 'panel': case 'expand': return blocks(block.content,media);
    case 'table': return [block.content.map(row=>row.content.map(cell).join('')+'|').join('\n')];
    case 'mediaSingle': {
      const alt=block.content[0].attrs.alt?.trim();
      const source=media(block.content[0].attrs.id);
      if (source) return ['!'+source.replace(/[!()\s]/gu,encodeURIComponent)+(alt?'('+alt.replace(/[()!]/gu,' ')+')':'')+'!'];
      return alt?[escapeLines(escapeText(alt))]:[];
    }
  }
}

function blocks(content:readonly DocBlock[],media:Media):string[] {
  return typedPreformatted(content.flatMap((block):{text:string;typed?:true}[]=>{
    if (block.type!=='paragraph') return blockTexts(block,media).map(text=>({text}));
    const text=escapeLines(inline(block.content));
    return text.trim()?[{text,typed:true}]:[];
  }));
}

// https://www.redmine.org/projects/redmine/wiki/RedmineTextFormattingTextile: `!name!` embeds an attached file and `----` is a rule.
export function documentToTextile(document:RichDocument,media:Media=()=>undefined) {
  return blocks(document.content,media).join('\n\n');
}
