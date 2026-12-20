import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import type {RichDocument} from '@taskcup/shared';
import type {SourceMarkup} from '../src/modules/peer-sync/project-source';
import {convertAsanaText} from '../src/modules/peer-sync/providers/asana-html';
import {convertAzureHtml} from '../src/modules/peer-sync/providers/azure-devops-html';
import {githubText} from '../src/modules/peer-sync/providers/github-text';
import {redmineText} from '../src/modules/peer-sync/providers/redmine-text';
import {lostMarkup} from '../src/modules/peer-sync/writeback-losses';
import {wordsLost} from '../src/modules/peer-sync/writeback-visible-text';
import {documented} from './fixtures/source-description';

type Node={type:string;text?:string;content?:Node[]};
const html='<h2>Plan for dock 7</h2><p>Count <b>twelve</b> shelves, <i>then</i> report &eacute;t&eacute; 2025</p><ul><li>bolt<ul><li>nut</li></ul></li></ul><table><tr><th>Unit</th></tr><tr><td>Coolant 90</td></tr></table><pre>ship(5)</pre>';
const formats:[SourceMarkup['markup'],string,(text:string)=>{document?:RichDocument}][]=[
  ['markdown','## Plan for dock 7\n\nCount **twelve** shelves, *then* report &eacute;t&eacute; 2025\n\n- bolt\n  - nut\n\n> quoted words\n\n| Unit |\n| --- |\n| Coolant 90 |\n\n```js\nship(5)\n```\n\n[guide](https://docs.example/hidden "Hidden")',githubText],
  ['html',html,text=>convertAzureHtml(text,{projectKey:'WH',baseUrl:'https://dev.azure.com/wh'})],
  ['asana','<body>'+html.replace(/(<\/?)b>/gu,'$1strong>').replace(/(<\/?)i>/gu,'$1em>').replaceAll('th>','td>')+'</body>',text=>convertAsanaText(text,null,{projectKey:'WH',baseUrl:'https://app.asana.com'})],
  ['textile','h2. Plan for dock 7\n\nCount *twelve* shelves, _then_ report 2025\n\n* bolt\n** nut\n\n|_. Unit|\n|Coolant 90|\n\n<pre>\nship(5)\n</pre>\n\n"guide":https://docs.example/hidden',text=>redmineText(text)],
];

// Every document that differs from the given one by a single word its reader dropped.
function* withoutOneWord(document:RichDocument):Generator<[string,RichDocument]> {
  const texts=(nodes:Node[]):Node[]=>nodes.flatMap(node=>[...node.text?[node]:[],...texts(node.content??[])]);
  const count=texts(document.content as Node[]).length;
  for (let index=0;index<count;index++) {
    const words=texts(document.content as Node[])[index]!.text!.match(/[\p{L}\p{N}]+/gu)??[];
    for (const word of words) {
      const copy=structuredClone(document),node=texts(copy.content as Node[])[index]!;
      node.text=node.text!.replace(word,'')||' ';
      yield [word,copy];
    }
  }
}

for (const [markup,text,read] of formats) test(markup+': a word or a number the reader dropped is missed, whichever it is',()=>{
  const document=read(text).document!;
  assert.deepEqual(lostMarkup({markup,text},documented(document)),[]);
  let checked=0;
  for (const [word,copy] of withoutOneWord(document)) {
    if (/docs|hidden|https|example|class|pre/u.test(word)) continue;
    checked++;
    assert.notDeepEqual(lostMarkup({markup,text},documented(copy)),[],word);
  }
  assert.ok(checked>=16,String(checked));
});

const shown:[SourceMarkup['markup'],string,string,boolean][]=[
  ['markdown','![a](b.png){Replace cable before shipping}','![a](b.png)',true],
  ['markdown','![a](b.png =400x300){width=70%}','![a](other.png)',false],
  ['markdown','[Replace cable](before shipping)','[Replace cable]',true],
  ['markdown','[Replace cable][before shipping]','[Replace cable]',true],
  ['markdown','[guide][1]\n\n[1]: https://docs.example/7 "Seven"','[guide](https://docs.example/7 "Seven")',false],
  ['markdown','[guide][1]\n\n[1]:\n  https://docs.example/7\n  "Seven\n  days"','[guide](https://docs.example/7 "Seven days")',false],
  ['markdown','> [guide][the\\]1]\n>\n> [the\\]1]:\n> <https://docs.example/a 7>\n> (Seven)','> [guide](https://docs.example/7)',false],
  ['markdown','See [guide]\n\n[guide]: https://docs.example/7\n"Seven" days','See [guide](https://docs.example/7)',true],
  ['markdown','Plan [a]\n----\n[a]:\nhttps://docs.example/7\n\ntext [b]\n```\n7\n```\n[b]: https://docs.example/8\n> [c]\n>\n> [c]: https://docs.example/9','Plan a\n\ntext b\n```\n7\n```\n> c',false],
  ['markdown','See [guide]\n\n[guide]:\n\nReplace cable','See [guide]',true],
  ['markdown','Before [guide]:\nshipping','Before [guide]:',true],
  ['markdown','Before\n[guide]:\nshipping','Before\n[guide]:',true],
  ['markdown','1. one\n1. two','1. one\n2. two',false],
  ['markdown','2024\\. gada','gada',true],
  ['markdown','`&amp; [a](b)`','`&  a`',true],
  ['markdown','**Co**unt &eacute;t&eacute;','Count été',false],
  ['markdown','> ```\n> code\n\nsee [a](https://docs.example/long)','> ```\n> code\n> ```\n\nsee [a](https://docs.example/long)',false],
  ['markdown','```js title="x"\n7\n```','```\n7\n```',false],
  ['markdown','12 and 2','12 and',true],
  ['html','<p title="a > b">one</p><!-- two --><style>three</style>','<p>one</p>',false],
  ['html','<p>5 < 6 one</p>','<p>5 one</p>',true],
  ['html','<b>Co</b><b>unt</b>','<b>Count</b>',false],
  ['textile','h2(note). One','One',false],
  ['textile','!plan.png(shelf)! "a":https://docs.example/7','"a":https://docs.example/8',false],
  ['textile','count &#34;one&#34; (two)','count "one"',true],
];
for (const [markup,source,copy,expected] of shown) test(markup+': '+JSON.stringify(source)+(expected?' loses a word in ':' is whole in ')+JSON.stringify(copy),()=>
  assert.equal(wordsLost(markup,source,copy),expected));

test('text built to slow the reading down is read at once',()=>{
  const started=performance.now();
  for (const piece of ['](','](a (','`','` `` ','[a][','<a "','&#1','**a**b','<!--','\\','![a](b){width=1','> ```\n']) for (const markup of ['markdown','html','textile'] as const)
    wordsLost(markup,piece.repeat(100_000/piece.length),piece.repeat(50_000/piece.length));
  assert.ok(performance.now()-started<5000,String(performance.now()-started));
});

test('the words are found without the parsers that read descriptions',()=>{
  const imports=[...readFileSync(join(__dirname,'../src/modules/peer-sync/writeback-visible-text.ts'),'utf8').matchAll(/from '([^']+)'/gu)].map(([,name])=>name);
  assert.deepEqual(imports,['htmlparser2','./project-source'],'htmlparser2 only decodes one entity at a time');
});
