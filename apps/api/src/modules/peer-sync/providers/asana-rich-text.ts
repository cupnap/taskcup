import {safeHref,type DocBlock,type DocInline,type DocMark,type DocTaskList,type DocText,type RichDocument} from '@taskcup/shared';
import type {SourcePatch} from '../project-source';
import {noFiles,sourceDocument,writeRefused} from './writeback-text';

type LinkMark=Extract<DocMark,{type:'link'}>;
const unsupported=()=>writeRefused('description:unmapped-file');
const xmlForbidden=/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿\p{Cs}]/gu;
const escape=(value:string)=>value.replace(xmlForbidden,'�').replace(/&/gu,'&amp;').replace(/</gu,'&lt;').replace(/>/gu,'&gt;')
  .replace(/"/gu,'&quot;');
const markTags:Partial<Record<DocMark['type'],string>>={strong:'strong',em:'em',underline:'u',strike:'s',code:'code'};
const isLink=(mark:DocMark):mark is LinkMark=>mark.type==='link';
const isList=(block:DocBlock)=>block.type==='bulletList' || block.type==='orderedList' || block.type==='taskList';

function textHtml(node:DocText) {
  const marked=(node.marks??[]).reduce((html,mark)=>{
    const tag=markTags[mark.type];
    return tag?'<'+tag+'>'+html+'</'+tag+'>':html;
  },escape(node.text));
  const link=node.marks?.find(isLink);
  const href=link && safeHref(link.attrs.href);
  return href?'<a href="'+escape(href)+'">'+marked+'</a>':marked;
}

// Mentions and embedded files point to Taskcup records that have no Asana identifier here, so such a description is not written.
function inline(nodes:readonly DocInline[]=[],lineBreak='\n'):string {
  return nodes.map(node=>{
    switch (node.type) {
      case 'text': return textHtml(node);
      case 'hardBreak': return lineBreak;
      case 'emoji': return escape(node.attrs.text??node.attrs.shortName);
      case 'status': return escape(node.attrs.text);
      case 'date': {
        const time=Number(node.attrs.timestamp);
        return Number.isFinite(time)?new Date(time).toISOString().slice(0,10):'';
      }
      case 'mention': case 'mediaInline': throw unsupported();
    }
  }).join('');
}

function taskItems(list:DocTaskList):string {
  return list.content.map(item=>item.type==='taskList'?'<li><ul>'+taskItems(item)+'</ul></li>'
    :'<li>'+(item.attrs.state==='DONE'?'[x] ':'[ ] ')+inline(item.content)+'</li>').join('');
}

// Asana keeps headings, quotes and code out of list items, quotes and table cells; there they become their text.
function flat(block:DocBlock):string {
  switch (block.type) {
    case 'paragraph': case 'heading': return inline(block.content);
    case 'codeBlock': return escape((block.content??[]).map(node=>node.text).join(''));
    case 'rule': return '';
    case 'mediaSingle': throw unsupported();
    case 'bulletList': case 'orderedList': return block.content.map(item=>lines(item.content)).join('\n');
    case 'taskList': return block.content.map(item=>item.type==='taskList'?flat(item):(item.attrs.state==='DONE'?'[x] ':'[ ] ')+inline(item.content)).join('\n');
    case 'table': return block.content.map(row=>row.content.map(cell=>lines(cell.content)).join(' | ')).join('\n');
    case 'blockquote': case 'panel': case 'expand': return lines(block.content);
  }
}

function lines(blocks:readonly DocBlock[]):string {
  return blocks.map(flat).join('\n');
}

function listItem(content:readonly DocBlock[]) {
  return '<li>'+content.map((child,index)=>isList(child)?blockHtml(child):(index?'\n':'')+flat(child)).join('')+'</li>';
}

function blockHtml(block:DocBlock):string {
  switch (block.type) {
    case 'paragraph': return inline(block.content);
    case 'heading': {
      const tag=block.attrs.level===1?'h1':'h2';
      return '<'+tag+'>'+inline(block.content,' ')+'</'+tag+'>';
    }
    case 'bulletList': return '<ul>'+block.content.map(item=>listItem(item.content)).join('')+'</ul>';
    case 'orderedList': return '<ol>'+block.content.map(item=>listItem(item.content)).join('')+'</ol>';
    case 'taskList': return '<ul>'+taskItems(block)+'</ul>';
    case 'codeBlock': {
      const language=block.attrs?.language;
      return '<pre'+(language?' data-language="'+escape(language)+'"':'')+'>'+flat(block)+'</pre>';
    }
    case 'rule': return '<hr/>';
    case 'blockquote': case 'panel': return '<blockquote>'+lines(block.content)+'</blockquote>';
    case 'expand': return [...block.attrs?.title?['<strong>'+escape(block.attrs.title)+'</strong>']:[],...block.content.map(blockHtml)].join('\n');
    case 'table': return '<table>'+block.content.map(row=>'<tr>'+row.content.map(cell=>{
      const span=(name:'colspan'|'rowspan')=>{
        const value=cell.attrs?.[name];
        return value && value>1?' '+name+'="'+value+'"':'';
      };
      return '<td'+span('colspan')+span('rowspan')+'>'+lines(cell.content)+'</td>';
    }).join('')+'</tr>').join('')+'</table>';
    case 'mediaSingle': throw unsupported();
  }
}

// https://developers.asana.com/docs/rich-text: html_notes is XML under one <body>, paragraphs are separated by newlines,
// and only the listed tags are accepted.
export function documentToAsanaHtml(document:RichDocument) {
  return '<body>'+document.content.map(blockHtml).join('\n')+'</body>';
}

// Asana embeds no file by an address, so a description with an embedded file is refused.
export function asanaNotes(description:NonNullable<SourcePatch['description']>) {
  return documentToAsanaHtml(sourceDocument(description,noFiles).document);
}
