import assert from 'node:assert/strict';
import {test} from 'node:test';
import {lostMarkup} from '../src/modules/peer-sync/writeback-losses';
import {documented} from './fixtures/source-description';
import {connected,trackers} from './fixtures/source-trackers';
import {withWebhookEnv} from './fixtures/webhooks';
import {issueFixture} from './issues-fixture';

// Descriptions people write every day: links, lists, code, tables and line breaks. The previous release sent an edit of each one.
const markdown:Record<string,string>={
  'links':'See the [guide](https://docs.example/guide?id=4&lang=en#steps), [plan](https://Docs.Example/a%20b "Plan") and <https://docs.example/b>.',
  'a bare address':'Report: https://docs.example/a_b/report-2025.html?x=1&y=2 and ops@docs.example',
  'a link by reference':'See the [guide][1] and [plan].\n\n[1]: https://docs.example/guide\n[plan]: https://docs.example/plan "Plan"',
  'a reference over several lines':'See the [guide][1] today.\n\n[1]:\n  https://docs.example/guide/42\n  "Plan for dock 42"',
  'an address with other letters':'[Отчёт](https://пример.рф/отчёт/2025) and https://пример.рф/отчёт',
  'lists inside lists':'* Shelf\n  * Drawer\n    1. Bolt\n    2. Nut\n* Door\n\n5. five\n6. six',
  'a loose list':'- Shelf\n\n  second paragraph\n\n- Drawer\n\n  ```sh\n  make test\n  ```',
  'a list with equal numbers':'1. one\n1. two\n1. three',
  'a checklist':'- [ ] count\n- [x] report',
  'code':'Run `make test` or ``a ` b``\n\n```python\nif ready:\n  ship("a_b", 5 < 6)\n```\n\n~~~\nplain\n~~~\n\n    indented',
  'code in languages':['js','ts','tsx','sh','bash','console','yaml','json','sql','diff','go','kt','dockerfile','toml','env','hcl','log','vue'].map(name=>'```'+name+'\nvalue = 1\n```').join('\n\n'),
  'a table':'| Unit | Limit |\n| --- | ---: |\n| Coolant | 90 |\n| `a_b` | **5** |',
  'a table right after a line':'Limits:\n| Unit | Limit |\n|:--|:-:|\n| Coolant_1 | 90 |',
  'a table without outer bars':'Unit | Limit\n--- | ---\nCoolant | 90',
  'a table with bars in its cells':'| Part \\| serial | `x \\| y` |\n| --- | ---: |\n| A \\| 1 | `a \\| b` \\| c |',
  'a table with a break in a cell':'| Unit |\n| --- |\n| Coolant<br>Oil |',
  'line breaks':'one\ntwo  \nthree\\\nfour\r\nfive<br>six<br/>seven',
  'headings, quotes and a rule':'# Plan\n\nSteps\n-----\n\n> first\n> second\n\n***\n\n**bold** and *italic* and ***both***',
  'signs and entities':'5 &lt; 6 &amp; 7 &gt; 3 &copy; 2 * 3 * 4, snake_case, C:\\temp, #12, @dana, 100%, ~5, [x], a | b',
};
const html:Record<string,string>={
  'links':'<div>See the <a href="https://docs.example/guide?id=4&amp;lang=en#steps">guide</a>, <a href="HTTPS://Docs.Example/a b">plan</a>, <a href="mailto:ops@docs.example">us</a></div>',
  'links inside the collection':'<p><a href="docs/guide.html">guide</a> <a href="./docs/a.html?x=1#b">a</a> <a href="/fabrikam/app/_wiki/wikis/1">wiki</a> <a href="//docs.example/c">c</a> <a href="?id=4">four</a></p>',
  'lists inside lists':'<ul><li>Shelf<ul><li>Drawer<ol><li>Bolt</li></ol></li></ul></li><li><p>Door</p></li></ul><ol start="5"><li>five</li></ol>',
  'code':'<p>Run <code>make test</code></p><pre>if ready:\n  ship()</pre><pre><code class="language-python">if ready:\n  ship()\n</code></pre>',
  'a table':'<table style="width:100%;"><colgroup><col style="width:50%;"></colgroup><thead><tr><th>Unit</th><th>Limit</th></tr></thead><tbody><tr><td>Coolant<br>Oil</td><td><ul><li>90</li></ul></td></tr><tr><td colspan="2"><b>5</b></td></tr></tbody></table>',
  'line breaks':'one<br>two<br/><div>three<br></div><div><br></div><p>four<br>&nbsp;five</p>',
  'headings, quotes and a rule':'<h1>Plan</h1><h3>Steps</h3><blockquote>first<br>second</blockquote><hr><b>bold</b> <i>italic</i> <b><i>both</i></b> <u>line</u> <strike>old</strike>',
  'signs and entities':'<p>5 &lt; 6 &amp; 7 &gt; 3 &copy; 2 * 3, snake_case, &eacute;t&eacute;, C:\\temp &#8364;5</p>',
};
const asana:Record<string,string>={
  'links':'<body>See the <a href="https://docs.example/guide?id=4&amp;lang=en#steps">guide</a> and <a href="https://docs.example/b">https://docs.example/b</a></body>',
  'lists inside lists':'<body><ul><li>Shelf<ul><li>Drawer<ol><li>Bolt</li></ol></li></ul></li><li>Door</li></ul></body>',
  'code':'<body>Run <code>make test</code><pre>if ready:\n  ship()</pre></body>',
  'a table':'<body><table><tr><td>Unit</td><td><strong>Limit</strong></td></tr><tr><td colspan="2">90</td></tr></table></body>',
  'line breaks':'<body>one\ntwo\n\nthree</body>',
  'headings, quotes and a rule':'<body><h1>Plan</h1><h2>Steps</h2><blockquote>first</blockquote><hr/><strong>bold</strong> <em>italic</em> <u>line</u> <s>old</s></body>',
};
const textile:Record<string,string>={
  'links':'h2. Plan\r\n\r\nSee the "guide":https://docs.example/guide?id=4&lang=en#steps, "two words":https://docs.example/b. And ("c":https://docs.example/c)',
  'a bare address':'h2. Plan\r\n\r\nReport: https://docs.example/a_b/report-2025.html?x=1&y=2',
  'lists inside lists':'h2. Plan\r\n\r\n* Shelf\r\n** Drawer\r\n*# Bolt\r\n* Door\r\n\r\n# five\r\n# six',
  'code':'h2. Plan\r\n\r\nRun @make test@ or @a_b@.\r\n\r\n<pre>\r\nif ready:\r\n  ship("a")\r\n</pre>\r\n\r\n<pre><code class="python">\r\nif ready:\r\n  ship()\r\n</code></pre>',
  'a table':'h2. Plan\r\n\r\n|_. Unit|_. Limit|\r\n|Coolant|90|\r\n|\\2. *both*|',
  'line breaks':'h2. Plan\r\n\r\none\r\ntwo\r\n\r\nthree',
  'headings, quotes and a rule':'h1. Plan\r\n\r\nh3. Steps\r\n\r\nbq. first\r\n\r\n----\r\n\r\n*bold* _italic_ +line+ -old-',
};
const monday={'line breaks':'one\ntwo\n\nthree https://docs.example/a?x=1'};
// GitLab names a file of the project from its root in three ways.
const gitlab={...markdown,'links to a file that was not transferred':'[log](/uploads/0a1b2c3d4e5f60718293a4b5c6d7e8ff/log.txt) [same](/-/project/7/uploads/0a1b2c3d4e5f60718293a4b5c6d7e8ff/log.txt)'};
const formats:Record<string,[Record<string,string>,'markdown'?][]>={'azure-devops':[[html],[markdown,'markdown']],asana:[[asana]],redmine:[[textile],[markdown]],monday:[[monday]],gitlab:[[gitlab]]};

for (const [provider,{setup}] of Object.entries(trackers)) for (const [texts,format] of formats[provider]??[[markdown]] as [Record<string,string>,'markdown'?][])
  test(provider+' takes back an ordinary description'+(texts===markdown?' in Markdown':''),async t=>{
    withWebhookEnv(t);
    const remote=await setup(t),{app}=await issueFixture(t),source=await connected(app,provider,remote);
    const refused:Record<string,string[]>={};
    for (const [name,text] of Object.entries(texts)) {
      remote.store(text,format);
      const issue=await source.readIssue!(remote.project,remote.issue,{projectKey:remote.project.key,merging:true});
      assert.ok(issue.availability==='available' && issue.merge);
      const document=issue.merge.source.document??issue.description.document;
      const lost=lostMarkup(issue.merge.source,document?documented(document):documented({type:'doc',version:1,content:text.split('\n').map(line=>({type:'paragraph',...line&&{content:[{type:'text',text:line}]}}))}));
      if (lost.length) refused[name]=lost;
    }
    assert.deepEqual(refused,{});
  });
