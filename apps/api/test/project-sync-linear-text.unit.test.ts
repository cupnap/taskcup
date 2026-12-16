import assert from 'node:assert/strict';
import {test} from 'node:test';
import {linearText} from '../src/modules/peer-sync/providers/linear-text';

const context={projectKey:'DOCK',baseUrl:'https://linear.app/acme',isUpload:(url:string)=>url.startsWith('https://uploads.linear.app/')};
const hrefs=(value:unknown):string[]=>JSON.stringify(value).match(/"href":"[^"]*"/gu)?.map(h=>h.slice(8,-1))??[];

test('https://linear.app/docs/editor Markdown becomes a rich document with local issue links',()=>{
  const text=linearText('See [DOCK-3](https://linear.app/acme/issue/DOCK-3/align-schedules) and [OPS-1](https://linear.app/acme/issue/OPS-1/x).',context);
  assert.deepEqual(hrefs(text.document),['/browse/DOCK-3','https://linear.app/acme/issue/OPS-1/x']);
  assert.deepEqual(text.warnings,[]);
});

test('Linear uploads inside text are reported instead of silently linking to a private host',()=>{
  const text=linearText('![scan](https://uploads.linear.app/acme/6f1d/scan.png)',context);
  assert.deepEqual(text.warnings,['unmapped-attachment']);
});

test('empty Linear descriptions stay empty and mention tokens stay plain text',()=>{
  assert.equal(linearText(null,context).text,'');
  const mention=linearText('Ping @[0f3c4a8e-1234-4abc-9def-001122334455]',context);
  assert.doesNotMatch(JSON.stringify(mention.document),/"type":"mention"/u);
});

// The destination project took another key in Taskcup: a link to an issue of the source project opens it through its
// transfer card, as Jira links do, instead of the same key in another Taskcup project.
test('a Linear issue link in a project with a changed Taskcup key opens the transferred issue through its card',()=>{
  const cardPath='/api/projects/2f0c8c1e-5d3a-4c55-9b1e-3f8d1a2b4c5d/imported-issue-cards/7a1e2b3c-4d5e-4f60-8a7b-9c0d1e2f3a4b/';
  const markdown='See [DOCK-3](https://linear.app/acme/issue/DOCK-3/align-schedules) and [OPS-1](https://linear.app/acme/issue/OPS-1/x).';
  assert.deepEqual(hrefs(linearText(markdown,{...context,targetKey:'WH',cardPath}).document),
    [cardPath+'DOCK-3','https://linear.app/acme/issue/OPS-1/x']);
  assert.deepEqual(hrefs(linearText(markdown,{...context,targetKey:'DOCK',cardPath}).document),
    ['/browse/DOCK-3','https://linear.app/acme/issue/OPS-1/x'],'the same key keeps the plain issue address');
});
