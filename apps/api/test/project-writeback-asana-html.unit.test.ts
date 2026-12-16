import assert from 'node:assert/strict';
import {test} from 'node:test';
import {documentToText,type DocBlock,type DocInline,type DocMark,type DocText,type RichDocument} from '@taskcup/shared';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {convertAsanaText} from '../src/modules/peer-sync/providers/asana-html';
import {asanaNotes,documentToAsanaHtml} from '../src/modules/peer-sync/providers/asana-rich-text';
import {described} from './fixtures/source-description';

const docs='https://developers.asana.com/docs/rich-text';
const context={projectKey:'WS0100',baseUrl:'https://app.asana.com'};
const text=(value:string,marks?:DocMark[]):DocText=>({type:'text',text:value,...marks&&{marks}});
const paragraph=(...content:DocInline[]):DocBlock=>({type:'paragraph',content});
const item=(...content:DocBlock[])=>({type:'listItem' as const,content});
const doc=(...content:DocBlock[]):RichDocument=>({type:'doc',version:1,content});

test(docs+' writes the task description subset under one body',()=>{
  const document=doc(
    {type:'heading',attrs:{level:1},content:[text('Shipping')]},
    paragraph(text('bold',[{type:'strong'}]),text(' '),text('italic',[{type:'em'}]),text(' '),text('under',[{type:'underline'}]),text(' '),
      text('gone',[{type:'strike'}]),text(' '),text('x=1',[{type:'code'}]),text(' '),text('site',[{type:'link',attrs:{href:'https://example.test/?a=1&b=2'}}])),
    {type:'paragraph'},
    {type:'heading',attrs:{level:3},content:[text('Small'),{type:'hardBreak'},text('heading')]},
    {type:'orderedList',content:[item(paragraph(text('One'))),item(paragraph(text('Two')),{type:'bulletList',content:[item(paragraph(text('Nested')))]})]},
    {type:'taskList',content:[{type:'taskItem',attrs:{localId:'a',state:'DONE'},content:[text('Weigh')]},{type:'taskItem',attrs:{localId:'b',state:'TODO'},content:[text('Print')]}]},
    {type:'blockquote',content:[paragraph(text('Quoted')),{type:'bulletList',content:[item(paragraph(text('inside')))]}]},
    {type:'codeBlock',attrs:{language:'sql'},content:[{type:'text',text:'select 1 < 2'}]},
    {type:'rule'},
    {type:'table',content:[{type:'tableRow',content:[{type:'tableCell',attrs:{colspan:2},content:[paragraph(text('Dock'))]}]},
      {type:'tableRow',content:[{type:'tableCell',content:[paragraph(text('A'))]},{type:'tableHeader',content:[paragraph(text('B'))]}]}]},
  );
  const html=documentToAsanaHtml(document);
  assert.equal(html,'<body><h1>Shipping</h1>\n'+
    '<strong>bold</strong> <em>italic</em> <u>under</u> <s>gone</s> <code>x=1</code> <a href="https://example.test/?a=1&amp;b=2">site</a>\n\n'+
    '<h2>Small heading</h2>\n<ol><li>One</li><li>Two<ul><li>Nested</li></ul></li></ol>\n<ul><li>[x] Weigh</li><li>[ ] Print</li></ul>\n'+
    '<blockquote>Quoted\ninside</blockquote>\n<pre data-language="sql">select 1 &lt; 2</pre>\n<hr/>\n'+
    '<table><tr><td colspan="2">Dock</td></tr><tr><td>A</td><td>B</td></tr></table></body>');
  const read=convertAsanaText(html,null,context);
  assert.deepEqual(read.warnings,[]);
  assert.deepEqual(read.document?.content.map(block=>block.type),
    ['heading','paragraph','paragraph','heading','orderedList','bulletList','blockquote','codeBlock','rule','table']);
  assert.equal(documentToText(read.document!),read.text);
});

test(docs+' escapes plain text and refuses nodes without an Asana identifier',()=>{
  assert.equal(asanaNotes(described('a < b & "c"\u0001')),'<body>a &lt; b &amp; &quot;c&quot;�</body>');
  assert.equal(documentToAsanaHtml(doc()),'<body></body>');
  const refused=(error:unknown)=>error instanceof SourceFailure && error.reason==='invalid-response';
  assert.throws(()=>documentToAsanaHtml(doc(paragraph(text('Ask '),{type:'mention',attrs:{id:'b37f5d01-8293-4091-8679-938be879c364'}}))),refused);
  assert.throws(()=>documentToAsanaHtml(doc({type:'mediaSingle',content:[{type:'media',attrs:{type:'file',id:'8abcb59a-dd50-431f-8db7-f6953b7d8001'}}]})),refused);
  assert.equal(documentToAsanaHtml(doc(paragraph(text('javascript',[{type:'link',attrs:{href:'javascript:alert(1)'}}])))),'<body>javascript</body>',
    'an unsafe link keeps only its text');
});
