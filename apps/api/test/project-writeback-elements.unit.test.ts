import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {SourceFile,SourceMarkup,SourceText} from '../src/modules/peer-sync/project-source';
import {convertAsanaText} from '../src/modules/peer-sync/providers/asana-html';
import {convertAzureHtml} from '../src/modules/peer-sync/providers/azure-devops-html';
import {githubText} from '../src/modules/peer-sync/providers/github-text';
import {redmineText} from '../src/modules/peer-sync/providers/redmine-text';
import {documentToTextile} from '../src/modules/peer-sync/providers/redmine-textile';
import {lostMarkup} from '../src/modules/peer-sync/writeback-losses';
import {documented} from './fixtures/source-description';

// Every element a format has, read into a Taskcup document and written back. What the copy does not hold keeps the description unsent.
type Format=Pick<SourceMarkup,'markup'|'address'>&{read:(text:string)=>SourceText};
const plan='5b0c6d6e-2f4a-4c39-9a7e-0d7c4b1e9a10';
const files:ReadonlyMap<string,SourceFile>=new Map([[plan,{remoteId:'9001',reference:'plan.png',name:'plan.png',mediaType:'image/png'}]]);
const html:Format={markup:'html',address:href=>new URL(href,'https://dev.azure.com/wh/').href,read:text=>convertAzureHtml(text,{projectKey:'WH',baseUrl:'https://dev.azure.com/wh',attachments:new Map([[plan,plan]])})};
const asana:Format={markup:'asana',read:text=>convertAsanaText(text,null,{projectKey:'WH',baseUrl:'https://app.asana.com'})};
const markdown:Format={markup:'markdown',read:githubText};
const textile:Format={markup:'textile',read:text=>redmineText(text)};
const lost=({markup,address,read}:Format,text:string)=>[...new Set(lostMarkup({markup,text,address},documented(read(text).document!,files)))].map(code=>code.split(':')[1]!.replace(/^(?:unmapped|source)-/u,'')).sort();
const held:string[]=[],file=['file'],element=['markup'];

// https://html.spec.whatwg.org/multipage/indices.html#elements-3
const harmless='div span p br wbr font section article header footer main aside nav label thead tbody tfoot colgroup col link meta style script title template head body html'.split(' ');
const kept='b strong i em u ins s strike del code kbd samp tt sub sup h1 h2 h3 h4 h5 h6 blockquote pre ul ol li table tr td th hr a img'.split(' ');
const others=('abbr address area audio bdi bdo big button canvas caption center cite data datalist dd details dfn dialog dl dt embed fieldset figcaption figure form '+
  'hgroup iframe input legend map mark math menu meter noscript object optgroup option output picture progress q ruby rt rp search select small summary svg textarea time var video').split(' ');
const voids=new Set('area br col embed hr img input link meta source track wbr'.split(' '));
for (const name of [...harmless,...others]) test('HTML: <'+name+'> '+(harmless.includes(name)?'only wraps its text':'is an element Taskcup does not hold'),()=>{
  const inner='<'+name+'>'+(voids.has(name)?'':'twelve shelves</'+name+'>');
  const hidden=['style','script','title','template','head'].includes(name);
  assert.deepEqual(lost(html,'<p>Count</p>'+inner+'<p>report</p>'),harmless.includes(name)?held:element,hidden?'its text is not shown':undefined);
});
const wrapped:Record<string,string>={li:'<ul><li>one</li></ul>',tr:'<table><tr><td>one</td></tr></table>',td:'<table><tr><td>one</td></tr></table>',
  th:'<table><tr><th>one</th></tr></table>',ul:'<ul><li>one</li></ul>',ol:'<ol><li>one</li></ol>',table:'<table><tr><td>one</td></tr></table>',hr:'<hr>',
  a:'<a href="https://docs.example/guide">one</a>',img:'<img src="https://dev.azure.com/wh/_apis/wit/attachments/'+plan+'?fileName=plan.png" alt="plan">'};
for (const name of kept) test('HTML: <'+name+'> comes back',()=>assert.deepEqual(lost(html,'<p>Count</p>'+(wrapped[name]??'<'+name+'>one</'+name+'>')+'<p>report</p>'),held));

const cases:[string,Format,[string,string,string[]][]][]=[
  ['HTML',html,[
    ['a title of a table','<table><caption>Mandatory thresholds</caption><tbody><tr><th>Unit</th></tr><tr><td>Coolant</td></tr></tbody></table>',element],
    ['a table with joined cells','<table><tr><td colspan="2">Coolant</td></tr><tr><td rowspan="2">90</td><td>C</td></tr><tr><td>F</td></tr></table>',held],
    ['a list counted from five','<ol start="5"><li>five</li><li>six</li></ol>',held],
    ['a list counted backwards','<ol reversed><li>two</li><li>one</li></ol>',element],
    ['a list item with a number of its own','<ol><li>one</li><li value="7">seven</li></ol>',element],
    ['lists inside lists','<ul><li>one<ol><li>two<ul><li>three</li></ul></li></ol></li><li>four</li></ul>',held],
    ['a checkbox','<ul><li><input type="checkbox" checked>count</li></ul>',element],
    ['bold text in pieces','<p><b>Count</b><b> the</b> <strong>stock <i>now</i></strong></p>',held],
    ['bold lines without a break between them','<b><div>Count</div><div>report</div></b>',element],
    ['bold code','<p><b><code>make</code></b></p>',element],
    ['code inside bold text','<p><b>run <code>make</code> now</b></p>',held],
    ['indented code','<pre><code class="language-python">if a:\n    b()\n</code></pre>',held],
    ['a link inside the collection','<p><a href="/wh/app/_workitems/edit/12">Feature 12</a></p>',held],
    ['a link to a place in the text','<p><a href="#steps">Steps</a></p>',element],
    ['a link a browser must not open','<p><a href="file://server/share/plan.xlsx">plan</a></p>',element],
    ['a picture in a link','<p><a href="https://docs.example"><img src="https://dev.azure.com/wh/_apis/wit/attachments/'+plan+'?fileName=plan.png"></a></p>',element],
    ['two pictures of which one is held','<p><img src="https://dev.azure.com/wh/_apis/wit/attachments/'+plan+'?fileName=plan.png"> <img src="https://files.example/b.png"></p>',file],
    ['text around spaces an editor inserts','<p>Count&nbsp;the\u200b  stock</p>',held],
    ['an unknown element','<p>Count <x-chart>12</x-chart></p>',element],
  ]],
  ['Asana',asana,[
    ['what its editor writes','<body><h1>Plan</h1><h2>Steps</h2><strong>a</strong> <em>b</em> <u>c</u> <s>d</s> <code>e</code>\n<ul><li>one<ol><li>two</li></ol></li></ul>\n<blockquote>quote</blockquote><pre>a\n  b</pre><hr><a href="https://docs.example">guide</a></body>',held],
    ['a table','<body><table><tr><td colspan="2">a</td></tr><tr><td>b</td><td>c</td></tr></table></body>',held],
    ['a person','<body><a href="https://app.asana.com/0/12/list" data-asana-gid="12" data-asana-type="user">@Dana</a> checks</body>',element],
    ['bold text in a table','<body><table><tr><td><strong>a</strong></td></tr></table></body>',held],
    ['a small heading','<body><h4>Steps</h4></body>',element],
    ['an embedded page','<body>Plan<object type="application/vnd.asana.external_media" data="https://video.example/1"></object></body>',element],
  ]],
  // https://github.github.com/gfm/ and the extensions trackers add to it
  ['Markdown',markdown,[
    ['headings of six levels','# a\n\n## b\n\n### c\n\n#### d\n\n##### e\n\n###### f',held],
    ['a paragraph, a rule and a line break','one  \ntwo\\\nthree\n\n---\n\nfour',held],
    ['emphasis','*a* _b_ **c** __d__ ***e***',held],
    ['inline code','`a` and ``b ` c``',held],
    ['bold code','**`make`**',element],
    ['fenced and indented code','```ts\nconst a = 1;\n```\n\n~~~\n  b\n~~~\n\n    c',held],
    ['code in a language Taskcup does not colour','```hcl\na = 1\n```',held],
    ['a diagram written as code','```mermaid\ngraph TD\n```',element],
    ['lists inside lists','- a\n  1. b\n     - c\n\n5. five\n6. six',held],
    ['a quote','> a\n>\n> b',held],
    ['links of every kind','[a](https://docs.example/a "Title") <https://docs.example/b> [c][1] https://docs.example/d <ops@example.com>\n\n[1]: https://docs.example/c',held],
    ['a link inside the repository','[guide](docs/guide.md)',element],
    ['escaped characters and entities','\\*a\\* 5 &lt; 6 &amp; &copy;',held],
    ['struck text','~~a~~ b',held],
    ['a table','| a | b |\n|---|---|\n| c | d |',held],
    ['a table with a bar inside a cell','| a | b |\n|---|---|\n| c \\| d | e |',held],
    ['a checklist','- [ ] a\n- [x] b',held],
    ['a picture','![plan](https://files.example/plan.png)',file],
    ['a picture with its address below','![plan][p]\n\n[p]: https://files.example/plan.png',file],
    ['an HTML element','a <kbd>b</kbd>',element],
    ['an HTML comment','a\n\n<!-- keep -->',element],
    ['a footnote','a[^1]\n\n[^1]: b',element],
    ['an alert','> [!NOTE]\n> a',element],
    ['a wiki link','[[Home]]',element],
    ['a quote in a quote','> a\n>\n> > b',element],
    ['text in the form of markup','`![plan](https://files.example/plan.png)` and `- [ ]`',held],
  ]],
  // https://www.redmine.org/projects/redmine/wiki/RedmineTextFormattingTextile and https://textile-lang.com
  ['Textile',textile,[
    ['headings of six levels','h1. a\n\nh2. b\n\nh3. c\n\nh4. d\n\nh5. e\n\nh6. f',held],
    ['a heading with a class','h2. a\n\nh3(note). b',element],
    ['an aligned paragraph','h2. a\n\np=. b',element],
    ['a paragraph with a signature','h2. a\n\np. b',element],
    ['phrases','h2. a\n\n*b* _c_ +d+ -e- ^f^ ~g~',held],
    ['doubled phrases','h2. a\n\n**b** __c__',element],
    ['a citation','h2. a\n\n??b??',element],
    ['a coloured phrase','h2. a\n\n%{color:red}b%',element],
    ['inline code','h2. a\n\n@b@',held],
    ['code','h2. a\n\n<pre>\nb *c* _d_\n</pre>',held],
    ['code in a language','h2. a\n\n<pre><code class="ruby">\nputs 1\n</code></pre>',held],
    ['a code signature','h2. a\n\nbc. b',element],
    ['text without markup','h2. a\n\n<notextile>*b*</notextile>',held],
    ['lists inside lists','h2. a\n\n* b\n** c\n*# d\n# e',held],
    ['a definition list','h2. a\n\n- b := c',element],
    ['a quote','bq. a\n\nb',held],
    ['a table','h2. a\n\n|b|c|\n|d|e|',held],
    ['a table with a header','h2. a\n\n|_. b|_. c|\n|d|e|',held],
    ['a table with joined cells','h2. a\n\n|\\2. b|\n|c|d|',held],
    ['code whose spaces matter','h2. a\n\n<pre>\nif b\n  c + d + e\n</pre>',held],
    ['a rule','h2. a\n\n----\n\nb',held],
    ['a link','h2. a\n\n"b":https://docs.example/b',held],
    ['a link inside Redmine','h2. a\n\n"b":/projects/b',element],
    ['an address in the text','h2. a\n\nhttps://docs.example/b',held],
    ['a wiki page','h2. a\n\n[[Guide|b]]',element],
    ['a macro','h2. a\n\n{{toc}}',element],
    ['a reference with quotes','h2. a\n\nversion:"1.0 beta"',element],
    ['references to issues','h2. a\n\n#12, commit:4f5e, r12',held],
    ['a person','h2. a\n\nask @dana',held],
    ['a footnote','h2. a\n\nb[1]\n\nfn1. c',element],
    ['a picture','h2. a\n\n!plan.png!',file],
    ['a network path','h2. a\n\n\\\\server\\share',element],
    ['an HTML element','h2. a\n\nb <del>c</del>',held],
  ]],
];
for (const [name,format,rows] of cases) for (const [title,text,expected] of rows)
  test(name+': '+title+(expected.length?' would be lost':' comes back'),()=>assert.deepEqual(lost(format,text),expected));

test('text whose Redmine format is not told must come back in both formats',()=>{
  const unsure=(text:string)=>lost({markup:'markdown-or-textile',read:source=>redmineText(source)},text);
  assert.deepEqual(unsure('Count the stock\n\n1. first\n2. second'),held);
  assert.deepEqual(unsure('Count _the_ stock'),held);
  assert.deepEqual(unsure('Count *the* stock'),element,'bold in Textile, italic in Markdown');
});

// https://www.redmine.org/projects/redmine/wiki/RedmineTextFormattingTextile#Images: the text in brackets is the title of the picture.
test('a Textile picture keeps its title in both directions',()=>{
  const plan='0b1c2d3e-4f50-4617-8a9b-0c1d2e3f4a5b',photo='1b1c2d3e-4f50-4617-8a9b-0c1d2e3f4a5b';
  const text='h2. Dock\n\n!plan.png(Схема 42)!\n\n* !{width:40%}photo.png(Shelf)!\n\n!plan.png(Second look)!\n\n!photo.png!';
  const {document}=redmineText(text,{projectKey:'WH',files:new Set(['plan.png','photo.png']),attachments:new Map([['plan.png',plan],['photo.png',photo]])});
  const written=documentToTextile(document!,id=>id===plan?'plan.png':'photo.png');
  assert.deepEqual(written.split('\n').filter(line=>line.startsWith('!')),['!plan.png(Схема 42)!','!plan.png(Second look)!','!photo.png!'],'the title in the list stays with its own picture');
  const named=redmineText('h2. Dock\n\n{noformat}\n!plan.png(Example)!\n{noformat}\n\n!plan.png!',{projectKey:'WH',files:new Set(['plan.png']),attachments:new Map([['plan.png',plan]])});
  assert.doesNotMatch(JSON.stringify(named.document),/"alt"/u,'a title named in code is not given to the picture');
});
