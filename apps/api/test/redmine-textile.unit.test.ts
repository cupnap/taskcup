import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {DocBlock,DocInline,RichDocument} from '@taskcup/shared';
import {documentToTextile} from '../src/modules/peer-sync/providers/redmine-textile';

const doc=(...content:DocBlock[]):RichDocument=>({type:'doc',version:1,content});
const p=(...content:DocInline[]):DocBlock=>({type:'paragraph',content});
const text=(value:string,...marks:NonNullable<Extract<DocInline,{type:'text'}>['marks']>):DocInline=>({type:'text',text:value,...marks.length>0 && {marks}});
const item=(...content:DocBlock[])=>({type:'listItem' as const,content});
const cell=(type:'tableCell'|'tableHeader',value:string)=>({type,content:[p(text(value))]});

test('https://www.redmine.org/projects/redmine/wiki/RedmineTextFormattingTextile phrases, links and code',()=>{
  assert.equal(documentToTextile(doc({type:'heading',attrs:{level:2},content:[text('Шаги')]},
    p(text('Сверить '),text('накладные',{type:'strong'}),text(', см. '),text('регламент',{type:'link',attrs:{href:'https://wiki.example/r'}}),
      text(' и '),text('stock_v2',{type:'code'})))),
  'h2. Шаги\n\nСверить *накладные*, см. "регламент":https://wiki.example/r и @stock_v2@');
  assert.equal(documentToTextile(doc(p(text('пред'),text('вар',{type:'em'}),text('ительно')))),'пред[_вар_]ительно',
    'a phrase inside a word uses the bracketed form');
  assert.equal(documentToTextile(doc(p(text('https://wiki.example/r',{type:'link',attrs:{href:'https://wiki.example/r'}})))),
    'https://wiki.example/r','a bare address stays an automatic link');
});

test('Textile markup in plain text is escaped as character references',()=>{
  assert.equal(documentToTextile(doc(p(text('* не список и 2*3=6, -минус- "цитата"')))),
    '&#42; не список и 2*3=6, &#45;минус&#45; &#34;цитата&#34;');
  assert.equal(documentToTextile(doc(p(text('строка'),{type:'hardBreak'},text('h2. не заголовок')))),'строка\n&#104;2. не заголовок');
});

test('lists, tables, quotes and code blocks use Textile block syntax',()=>{
  assert.equal(documentToTextile(doc(
    {type:'bulletList',content:[item(p(text('Паллеты')),{type:'orderedList',content:[item(p(text('A-1')))]}),item(p(text('Коробки')))]},
    {type:'table',content:[{type:'tableRow',content:[cell('tableHeader','Ячейка'),cell('tableHeader','Остаток')]},
      {type:'tableRow',content:[cell('tableCell','A|1'),cell('tableCell','5')]}]},
    {type:'blockquote',content:[p(text('Цитата'))]},
    {type:'codeBlock',content:[{type:'text',text:'a < b\n*x*'}]})),
  '* Паллеты\n*# A-1\n* Коробки\n\n|_. Ячейка|_. Остаток|\n|A&#124;1|5|\n\nbq. Цитата\n\n<pre>a < b\n*x*</pre>');
});
