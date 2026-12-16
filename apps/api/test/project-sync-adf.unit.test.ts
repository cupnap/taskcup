import assert from 'node:assert/strict';
import {test} from 'node:test';
import {checkDocument,documentReferences,issueCommentTextSchema,issueDescriptionSchema} from '@taskcup/shared';
import {convertAdf} from '../src/modules/peer-sync/providers/jira-adf';

const docs='https://developer.atlassian.com/cloud/jira/platform/apis/document/';
const baseUrl='https://warehouse.example';
const mediaId='4478e39c-cf9b-41d1-ba92-68589487cd75';
const localAttachment='8abcb59a-dd50-431f-8db7-f6953b7d8001';
const localPerson='b37f5d01-8293-4091-8679-938be879c364';
const context={projectKey:'SHOP',baseUrl,people:new Map([['account:1',localPerson]]),attachments:new Map([[mediaId,localAttachment]])};
const paragraph=(...content:unknown[])=>({type:'paragraph',content});
const text=(value:string)=>({type:'text',text:value});
const document=(...content:unknown[])=>({type:'doc',version:1,content});

test(docs+'structure/ preserves headings, lists, tables, code, quotes, panels and emoji',()=>{
  const para=paragraph(text('Проверка заказа'));
  const table={type:'table',attrs:{isNumberColumnEnabled:false,layout:'center',width:900,displayMode:'default'},
    content:[{type:'tableRow',content:[{type:'tableHeader',content:[para]},{type:'tableCell',attrs:{colspan:2},content:[para]}]}]};
  const input=document({type:'heading',attrs:{level:2,localId:'header-1'},content:[text('Отгрузка')]},
    {type:'orderedList',attrs:{order:3},content:[{type:'listItem',content:[para,
      {type:'bulletList',content:[{type:'listItem',content:[para]}]}]}]},table,
    {type:'codeBlock',attrs:{language:'sql'},content:[text('select 1\n-- 注文')]},
    {type:'blockquote',content:[para]},{type:'panel',attrs:{panelType:'warning'},content:[para]},
    paragraph({type:'emoji',attrs:{shortName:':grinning:',text:'😀'}},
      {type:'emoji',attrs:{shortName:':awthanks:',id:'atlassian-awthanks',text:':awthanks:'}}));
  const result=convertAdf(input,context);
  assert.deepEqual(result.document?.content.map(node=>node.type),input.content.map(node=>(node as {type:string}).type));
  assert.deepEqual(result.document?.content[1],input.content[1]);
  assert.deepEqual(result.document?.content[2],{...table,attrs:{isNumberColumnEnabled:false}});
  assert.equal(checkDocument(result.document).ok,true);
  assert.match(result.text,/select 1\n-- 注文/);
  assert.match(result.text,/😀:awthanks:/);
});

test(docs+'nodes/mention/ maps identities and '+docs+'nodes/media/ maps attachment IDs without trusting source UUIDs',()=>{
  const mention=(id:string,label:string)=>({type:'mention',attrs:{id,text:label,userType:'DEFAULT'}});
  const media=(id:string,alt:string)=>({type:'media',attrs:{type:'file',id,alt,collection:'MediaServicesSample',width:225,height:225}});
  const result=convertAdf(document(paragraph(mention('account:1','@Склад'),text(' / '),mention(localPerson,'@Внешний')),
    {type:'mediaGroup',content:[media(mediaId,'упаковка.png'),media(localAttachment,'доставка.png')]}),context);
  assert.ok(result.document);
  const refs=documentReferences(result.document);
  assert.deepEqual(refs.mentionIds,[localPerson]);
  assert.deepEqual(refs.mediaIds,[localAttachment]);
  assert.match(result.text,/@Склад \/ @Внешний/);
  assert.match(result.text,/упаковка.png/);
  assert.match(result.text,/доставка.png/);
  assert.ok(result.warnings.includes('unmapped-attachment'));
  assert.ok(result.warnings.includes('unmapped-mention'));
});

test(docs+'nodes/inlineCard/ rewrites same-site issue links and keeps other safe destinations',()=>{
  const link=(href:string,label:string)=>({...text(label),marks:[{type:'link',attrs:{href}}]});
  const result=convertAdf(document(paragraph({type:'inlineCard',attrs:{url:baseUrl+'/browse/SHOP-123'}},
    link('/browse/SHOP-6','заказ'),link('/browse/TEAM-1','поставка'),
    link('https://other.example/browse/SHOP-6','чужой сайт'),link('javascript:void(0)','подпись'))),context);
  assert.deepEqual(result.document,document(paragraph(
    link('/browse/SHOP-123','SHOP-123'),link('/browse/SHOP-6','заказ'),link(baseUrl+'/browse/TEAM-1','поставка'),
    link('https://other.example/browse/SHOP-6','чужой сайт'),text('подпись'))));
  assert.ok(result.warnings.includes('unsafe-link'));
});

test(docs+'structure/ reports unknown nodes and retains their readable children and surrounding formatting',()=>{
  const result=convertAdf(document({type:'heading',attrs:{level:1},content:[text('Начало')]},
    {type:'futureWidget',content:[paragraph(text('Сохранить текст'))]},
    paragraph({type:'futureInline',content:[text('Конец')]})),context);
  assert.deepEqual(result.document,document({type:'heading',attrs:{level:1},content:[text('Начало')]},
    paragraph(text('Сохранить текст')),paragraph(text('Конец'))));
  assert.deepEqual(result.warnings.sort(),['unknown-node:futureInline','unknown-node:futureWidget']);
});

test(docs+'nodes/doc/ null and empty ADF have an empty Taskcup document',()=>{
  for (const raw of [null,document()]) assert.deepEqual(convertAdf(raw,context),{document:document(),text:'',warnings:[]});
});

test(docs+'nodes/media/ preserves a linked image and reports unsupported media marks',()=>{
  const href=baseUrl+'/browse/SHOP-52';
  const input={type:'mediaSingle',attrs:{layout:'center'},content:[{type:'media',attrs:{
    type:'file',id:mediaId,collection:'MediaServicesSample',alt:'moon.jpeg',width:225,height:225,
  },marks:[{type:'link',attrs:{href}},{type:'border',attrs:{color:'#091e4224',size:2}}]}]};
  const result=convertAdf(document(input),context);
  assert.deepEqual(result.document?.content[1],paragraph({...text('SHOP-52'),marks:[{type:'link',attrs:{href:'/browse/SHOP-52'}}]}));
  assert.deepEqual(result.warnings,['unknown-mark:border']);
});

test(docs+'structure/ leaves a valid, reported document when a rich text limit is exceeded',()=>{
  const input=document({type:'codeBlock',content:[text('x\n'.repeat(20000))]});
  const result=convertAdf(input,context);
  assert.ok(result.warnings.includes('document-limit'));
  assert.ok(checkDocument(result.document).ok);
});

test('Jira Cloud description and comment migration preserves all 32,767 Unicode characters',()=>{
  const value='заказ😀'.repeat(5460)+'КОНЕЦ😀!';
  assert.equal(Array.from(value).length,32767);
  const result=convertAdf(document(paragraph(text(value))),context);
  assert.equal(result.text.length,value.length);
  assert.ok(result.text.endsWith('КОНЕЦ😀!'));
  assert.deepEqual(result.warnings,[]);
  assert.equal(checkDocument(result.document).ok,true);
  assert.equal(issueDescriptionSchema.safeParse(value).success,true);
  assert.equal(issueCommentTextSchema.safeParse(value).success,true);
});

test('Jira decisions keep their state and layout columns keep their reading order',()=>{
  const result=convertAdf(document({type:'decisionList',content:[
    {type:'decisionItem',attrs:{state:'DECIDED'},content:[text('Ship the order')]},
    {type:'decisionItem',attrs:{state:'UNDECIDED'},content:[text('Choose a carrier')]},
  ]},{type:'layoutSection',content:[
    {type:'layoutColumn',content:[paragraph(text('First column'))]},
    {type:'layoutColumn',content:[paragraph(text('Second column'))]},
  ]}),context);
  assert.equal(result.text,'[Decision: DECIDED]\nShip the order\n[Decision: UNDECIDED]\nChoose a carrier\nFirst column\nSecond column');
  assert.deepEqual(result.warnings,[]);
  assert.equal(checkDocument(result.document).ok,true);
});

test('Jira text survives the Taskcup structure limit when its authored length fits',()=>{
  const units=Array.from({length:10_100},(_,i)=>({...text(i===10_099?'КОНЕЦ':'а'),marks:[{type:i%2?'strong':'em'}]}));
  const result=convertAdf(document(paragraph(...units)),context);
  assert.equal(result.text.length,10_104);
  assert.ok(result.text.endsWith('КОНЕЦ'));
  assert.ok(result.warnings.includes('document-limit'));
  assert.ok(checkDocument(result.document).ok);
});

test('Jira text at the exact limit keeps the tail across paragraph boundaries',()=>{
  const first='а'.repeat(32_762),last='КОНЕЦ';
  const lines=[paragraph(text(first)),paragraph(text(last))];
  const rich=convertAdf(document(...lines),context);
  assert.equal(rich.text,first+'\n'+last);
  assert.ok(checkDocument(rich.document).ok);

  const marked={...text('а'),marks:[{type:'strong'}]};
  const em={...text('а'),marks:[{type:'em'}]};
  const crowded=Array.from({length:10_100},(_,i)=>i%2?marked:em);
  const flattened=convertAdf(document(paragraph(...crowded,text(first.slice(crowded.length))),lines[1]),context);
  assert.equal(flattened.text,first+last);
  assert.ok(flattened.warnings.includes('document-limit'));
  assert.ok(checkDocument(flattened.document).ok);
});

test('Jira decision labels keep their state without displacing exact-limit source text',()=>{
  const first='а'.repeat(32_762),last='КОНЕЦ';
  const decision={type:'decisionList',content:[{type:'decisionItem',attrs:{state:'DECIDED'},content:[text(last)]}]};
  const result=convertAdf(document(paragraph(text(first)),decision),context);
  assert.equal(result.text,first+'\n[Decision: DECIDED]\n'+last);
  assert.deepEqual(result.warnings,[]);
  assert.ok(checkDocument(result.document).ok);

  const repeated=text('а');
  const crowded=Array.from({length:10_100},()=>repeated);
  const flattened=convertAdf(document(paragraph(...crowded,text(first.slice(crowded.length))),decision),context);
  assert.equal(flattened.text,first+last);
  assert.ok(flattened.warnings.includes('document-limit'));
  assert.ok(checkDocument(flattened.document).ok);
});
