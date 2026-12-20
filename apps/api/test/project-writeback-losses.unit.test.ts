import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {SourceMarkup,SourceText} from '../src/modules/peer-sync/project-source';
import {lostMarkup,unseenFiles} from '../src/modules/peer-sync/writeback-losses';
import {convertAsanaText} from '../src/modules/peer-sync/providers/asana-html';
import {convertAzureHtml} from '../src/modules/peer-sync/providers/azure-devops-html';
import {convertWorkItemText,workItemText} from '../src/modules/peer-sync/providers/azure-devops-text';
import {redmineText} from '../src/modules/peer-sync/providers/redmine-text';
import {youtrackWikiText} from '../src/modules/peer-sync/providers/youtrack-text';
import {documented} from './fixtures/source-description';

const file=['description:unmapped-file'],markup=['description:source-markup'];
const azureMarkdown=(text:string)=>({fields:{'System.Description':text},multilineFieldsFormat:{'System.Description':'Markdown'}});
const readers:Record<string,{markup:SourceMarkup['markup'];read:(text:string)=>SourceText;source?:(text:string)=>string|undefined}>={
  azure:{markup:'html',read:text=>convertAzureHtml(text,{projectKey:'WH',baseUrl:'https://dev.azure.com/wh'})},
  asana:{markup:'asana',read:text=>convertAsanaText(text,null,{projectKey:'WH',baseUrl:'https://app.asana.com'})},
  textile:{markup:'textile',read:text=>redmineText(text)},
  wiki:{markup:'verbatim',read:youtrackWikiText},
  'azure-markdown':{markup:'markdown',source:text=>workItemText(azureMarkdown(text)).text,
    read:text=>convertWorkItemText(azureMarkdown(text),{projectKey:'WH',baseUrl:'https://dev.azure.com/wh'})},
};
// What the source shows today and Taskcup's copy of the same text does not.
const cases:[keyof typeof readers,string,string,string[]][]=[
  ['azure','the editor\'s own formatting','<div><span style="font-size:14px;"><b><strong>Count</strong></b> the <i>stock</i></span><br></div><h2>Steps</h2><ol><li>one<ul><li>two</li></ul></li></ol><b></b>',[]],
  ['azure','a table, code and a rule','<table><tbody><tr><th>Shelf</th><td>4</td></tr></tbody></table><pre><code>const a = 1;</code></pre><hr><p>H<sub>2</sub>O <kbd>Enter</kbd></p>',[]],
  ['azure','text pasted from an office document','<p class=MsoNormal><a name="_Toc1"></a><o:p>Plan</o:p><!--EndFragment--></p>',[]],
  ['azure','a link to another work item','<a href="https://dev.azure.com/wh/app/_workitems/edit/12" data-vss-mention="version:1.0">Feature 12</a>',[]],
  ['azure','a picture pasted as data','<p>Plan <img src="data:image/png;base64,iVBORw0KGgo="></p>',file],
  ['azure','a person','<p><a href="#" data-vss-mention="version:2.0,5b0c6d6e-2f4a-4c39-9a7e-0d7c4b1e9a10">@Dana Planner</a> checks</p>',markup],
  ['azure','a collapsed section','<details><summary>Log</summary><p>text</p></details>',markup],
  ['azure','an embedded page','<p>Plan</p><iframe src="https://boards.example/1"></iframe>',markup],
  ['azure-markdown','lists and a link','**Count** the stock\n\n- first\n- [guide](https://docs.example/guide)',[]],
  ['azure-markdown','a picture','Plan ![shelf](https://dev.azure.com/wh/_apis/wit/attachments/5b0c6d6e-2f4a-4c39-9a7e-0d7c4b1e9a10?fileName=plan.png =200x)',file],
  ['azure-markdown','an instruction in braces after a picture','![Inspection](https://docs.example/photo.png){Replace cable before shipping} now',['description:unmapped-file']],
  ['azure-markdown','a person','@<8B0C6D6E-2F4A-4C39-9A7E-0D7C4B1E9A10> checks',markup],
  ['asana','a picture deleted in Asana','<body>Plan<img data-asana-gid="12" data-asana-deleted="true"></body>',[]],
  ['asana','a picture','<body>Plan<img data-asana-gid="12" src="https://files.example/12"></body>',file],
  ['textile','lists and phrases','h2. Steps\n\n* count *pallets*\n* print _labels_',[]],
  ['textile','a picture','h2. Steps\n\n!{width:200px}plan.png(Plan)!',file],
  ['textile','a link','* see "guide":https://docs.example/guide',[]],
  ['textile','inline code','* run @make test@ first',[]],
  ['textile','a macro, kept as it is written','h2. Steps\n\n{{collapse(Log)\ntext\n}}',[]],
  ['wiki','plain words','Count the stock',[]],
  ['wiki','wiki markup','Count *the* stock {code}a{code}',markup],
];
for (const [reader,name,text,expected] of cases) test(reader+': '+name+(expected.length?' would be lost':' stays'),()=>{
  const {markup,read,source=String}=readers[reader]!;
  assert.deepEqual([...new Set(lostMarkup({markup,text:source(text)!},documented(read(text).document!)))],expected);
});

test('a file that arrived after the last agreed description was never removed in Taskcup',()=>{
  const id='5b0c6d6e-2f4a-4c39-9a7e-0d7c4b1e9a10';
  const shown={type:'doc' as const,version:1 as const,content:[{type:'mediaSingle' as const,content:[{type:'media' as const,attrs:{type:'file' as const,id}}] as [never]}]};
  const without={...shown,content:[]};
  assert.deepEqual(unseenFiles(shown,without,[]),[id]);
  assert.deepEqual(unseenFiles(shown,without,[id]),[],'the person removed a picture the description had');
  assert.deepEqual(unseenFiles(shown,shown,[]),[]);
  assert.deepEqual(unseenFiles(shown,without,undefined),[id],'an older transfer does not say what the description showed');
});

test('the size of a picture is read, and any other text in braces after it stays in the description',()=>{
  const photo='be304185-6f41-4cad-a057-8192a3b4c5d6',address='https://dev.azure.com/wh/_apis/wit/attachments/'+photo+'?fileName=photo.png';
  const local='5f0e8a1c-2b3d-4e5f-8a9b-0c1d2e3f4a5b',files=new Map([[local,{remoteId:photo,reference:photo,name:'photo.png',mediaType:'image/png'}]]);
  const read=(braces:string)=>{
    const item=azureMarkdown('![Inspection]('+address+')'+braces),text=convertWorkItemText(item,{projectKey:'WH',baseUrl:'https://dev.azure.com/wh',attachments:new Map([[photo,local]])});
    return {shown:text.text.replace(/\s+/gu,' ').trim(),lost:lostMarkup({markup:'markdown',text:workItemText(item).text!},documented(text.document!,files))};
  };
  for (const braces of ['{Replace cable before shipping}','{70}','{.wide}','{width=wide}','{width}','{height 3 m}']) {
    const {shown,lost}=read(braces);
    assert.ok(shown.endsWith(braces),shown);
    assert.deepEqual(lost,[]);
  }
  for (const braces of ['{width=70%}','{width=100 height=50px}','{height="20px"}','{width=75%, height=10}']) {
    const {shown,lost}=read(braces);
    assert.doesNotMatch(shown,/width|height/u);
    assert.deepEqual(lost,[]);
  }
});
