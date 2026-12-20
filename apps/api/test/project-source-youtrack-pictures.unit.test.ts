import assert from 'node:assert/strict';
import {test} from 'node:test';
import {documentReferences} from '@taskcup/shared';
import {youtrackText} from '../src/modules/peer-sync/providers/youtrack-text';

const scan='5f0e8a1c-2b3d-4e5f-8a9b-0c1d2e3f4a5b';
const context={projectKey:'WH',attachments:new Map([['scan.png',scan],['план склада.png',scan]])};
const read=(text:string)=>{
  const {document,warnings,text:plain}=youtrackText(text,context);
  return {shown:documentReferences(document!).mediaIds,warnings,plain};
};

// https://www.jetbrains.com/help/youtrack/server/markdown-syntax-issues.html#images
for (const [name,text] of [
  ['alone','![](scan.png)'],
  ['with a size','![Scan](scan.png){width=70%}'],
  ['inside a link','[![Scan](scan.png)](https://docs.example/scan)'],
  ['with its address below the text','![Scan][plan]\n\n[plan]: scan.png'],
  ['with a name in other letters','![Scan](<план склада.png>)'],
] as const) test('YouTrack shows a picture '+name,()=>assert.deepEqual({...read(text),plain:''},{shown:[scan],warnings:[],plain:''}));

test('YouTrack: an example inside code is neither a picture nor changed',()=>{
  const inline=read('Write `![Scan](scan.png){width=70%}` here'),block=read('```\n![Scan](lost.png)\n```');
  assert.deepEqual([inline.shown,inline.warnings,block.shown,block.warnings],[[],[],[],[]]);
  assert.match(inline.plain,/!\[Scan\]\(scan\.png\)\{width=70%\}/u);
  assert.match(block.plain,/!\[Scan\]\(lost\.png\)/u);
});

test('YouTrack: a picture without a file leaves its name and is reported, and one from elsewhere stays a link',()=>{
  const lost=read('See ![](lost.png){width=70%} here'),foreign=read('![Map](https://maps.example/plan.png)');
  assert.deepEqual([lost.shown,lost.warnings,lost.plain],[[],['unmapped-attachment'],'See lost.png here']);
  assert.deepEqual([foreign.shown,foreign.warnings],[[],[]]);
});
