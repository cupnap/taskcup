import assert from 'node:assert/strict';
import {test} from 'node:test';
import {checkDocument,documentReferences} from '@taskcup/shared';
import {convertAsanaText} from '../src/modules/peer-sync/providers/asana-html';
import {asanaProjectKey} from '../src/modules/peer-sync/providers/asana-project';

const docs='https://developers.asana.com/docs/rich-text';
const baseUrl='https://app.asana.com';
const user='1200000000000011',file='1200000000000601',task='1200000000000302';
const localPerson='b37f5d01-8293-4091-8679-938be879c364',localFile='8abcb59a-dd50-431f-8db7-f6953b7d8001';
const context={projectKey:'WS0100',baseUrl};

test(docs+' keeps paragraphs, marks, lists, headings, code, quotes and tables',()=>{
  const html='<body><h1>Shipping</h1>First line\nSecond <strong>bold</strong> <em>italic</em> <u>under</u> <s>gone</s> <code>x=1</code>\n\n'+
    '<ul><li>One</li><li>Two<ol><li>Nested</li></ol></li></ul><blockquote>Quoted</blockquote><pre data-language="sql">select 1\n-- 注文</pre>'+
    '<hr/><table><tr><td colspan="2">Dock</td></tr><tr><td>A</td><td>B</td></tr></table></body>';
  const result=convertAsanaText(html,'ignored',context);
  assert.deepEqual(result.warnings,[]);
  assert.ok(result.document && checkDocument(result.document).ok);
  assert.deepEqual(result.document.content.map(node=>node.type),
    ['heading','paragraph','paragraph','paragraph','bulletList','blockquote','codeBlock','rule','table']);
  assert.deepEqual(result.document.content[2],{type:'paragraph',content:[{type:'text',text:'Second '},
    {type:'text',text:'bold',marks:[{type:'strong'}]},{type:'text',text:' '},{type:'text',text:'italic',marks:[{type:'em'}]},
    {type:'text',text:' '},{type:'text',text:'under',marks:[{type:'underline'}]},{type:'text',text:' '},
    {type:'text',text:'gone',marks:[{type:'strike'}]},{type:'text',text:' '},{type:'text',text:'x=1',marks:[{type:'code'}]}]});
  assert.match(result.text,/select 1/u);
});

test(docs+' maps mentions, task links and inline images through the transfer context',()=>{
  const html=`<body>Ask <a data-asana-gid="${user}" data-asana-type="user" data-asana-dynamic="true">@Mira Stone</a> about `+
    `<a data-asana-gid="${task}" data-asana-type="task" data-asana-dynamic="true">Ship pallets</a> and `+
    `<a href="https://example.com/plan">the plan</a><img data-asana-gid="${file}" data-asana-type="attachment" src="https://app.asana.com/full"></body>`;
  const unmapped=convertAsanaText(html,null,context);
  assert.deepEqual(unmapped.people,[{id:user,name:'Mira Stone',active:true}]);
  assert.deepEqual([...unmapped.warnings].sort(),['unmapped-attachment','unmapped-mention']);
  assert.match(unmapped.text,/@Mira Stone/u);
  const mapped=convertAsanaText(html,null,{...context,people:new Map([[user,localPerson]]),attachments:new Map([[file,localFile]])});
  assert.deepEqual(mapped.warnings,[]);
  assert.deepEqual(documentReferences(mapped.document!).mediaIds,[localFile]);
  const links=JSON.stringify(mapped.document);
  assert.ok(links.includes('https://app.asana.com/0/0/'+task));
  assert.ok(links.includes('https://example.com/plan'));
});

test(docs+' falls back to plain notes and drops deleted images',()=>{
  assert.equal(convertAsanaText(null,'Plain notes',context).text,'Plain notes');
  assert.equal(convertAsanaText(undefined,undefined,context).text,'');
  const deleted=convertAsanaText(`<body><img data-asana-gid="${file}" data-asana-type="attachment" data-asana-deleted="true"></body>`,null,context);
  assert.deepEqual(deleted.warnings,[]);
});

test('Asana project keys stay readable, unique and valid as issue key prefixes',()=>{
  assert.equal(asanaProjectKey('Winter Shipping','1200000000000100'),'WS0100');
  assert.equal(asanaProjectKey('Склад','1200000000000110'),'AS0110');
  assert.equal(asanaProjectKey('one two three four five six seven','1200000000004321'),'OTTFFS4321');
  for (const key of ['WS0100','AS0110','OTTFFS4321']) assert.match(key+'_1200000000000301-1',/^[A-Za-z][A-Za-z0-9_]{1,254}-[1-9][0-9]{0,9}$/u);
});
