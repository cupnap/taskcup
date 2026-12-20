import assert from 'node:assert/strict';
import {test} from 'node:test';
import {documentToMarkdown,documentToText,markdownToDocument,type RichDocument} from '@taskcup/shared';
import {SourceFailure,type SourceDescription,type SourceFile,type SourceText} from '../src/modules/peer-sync/project-source';
import {convertAsanaText} from '../src/modules/peer-sync/providers/asana-html';
import {asanaDueDay} from '../src/modules/peer-sync/providers/asana-tasks';
import {asanaNotes} from '../src/modules/peer-sync/providers/asana-rich-text';
import {convertAzureHtml} from '../src/modules/peer-sync/providers/azure-devops-html';
import {azureDueDay} from '../src/modules/peer-sync/providers/azure-devops-issue';
import {convertWorkItemText} from '../src/modules/peer-sync/providers/azure-devops-text';
import {azureDescription,azureMarkdown,azureNewDue} from '../src/modules/peer-sync/providers/azure-devops-writeback';
import {clickUpDueDay} from '../src/modules/peer-sync/providers/clickup-tasks';
import {clickUpDescription} from '../src/modules/peer-sync/providers/clickup-text';
import {githubText} from '../src/modules/peer-sync/providers/github-text';
import {githubBody} from '../src/modules/peer-sync/providers/github-writeback';
import {convertMarkdown} from '../src/modules/peer-sync/providers/gitlab-markdown';
import {gitlabDescription} from '../src/modules/peer-sync/providers/gitlab-writeback';
import {linearText} from '../src/modules/peer-sync/providers/linear-text';
import {linearDescription} from '../src/modules/peer-sync/providers/linear-writeback';
import {plainText} from '../src/modules/peer-sync/providers/monday-values';
import {mondayLongText} from '../src/modules/peer-sync/providers/monday-writeback';
import {redmineText} from '../src/modules/peer-sync/providers/redmine-text';
import {redmineDescription} from '../src/modules/peer-sync/providers/redmine-writeback';
import {trelloDueDay} from '../src/modules/peer-sync/providers/trello-project-cards';
import {trelloText} from '../src/modules/peer-sync/providers/trello-project-text';
import {dueTime,framedMarkdown,shiftedDue} from '../src/modules/peer-sync/providers/writeback-text';
import {youtrackText} from '../src/modules/peer-sync/providers/youtrack-text';
import {youtrackDescription} from '../src/modules/peer-sync/providers/youtrack-writeback';

const scan='5b0c6d6e-2f4a-4c39-9a7e-0d7c4b1e9a10';
const text=['**Сверить** накладные, см. [спеку](https://docs.example/spec) и `код`','- первый\n- второй',
  '```ts\nconst pallets = 12;\n```'].join('\n\n');
const formatted=markdownToDocument(text);
const withImage:RichDocument={...formatted,content:[...formatted.content,{type:'mediaSingle',content:[{type:'media',attrs:{type:'file',id:scan,alt:'скан'}}]}]};
const file=(reference:string|null):ReadonlyMap<string,SourceFile>=>new Map([[scan,{remoteId:'9001',reference,name:'scan.png',mediaType:'image/png'}]]);
const described=(document:RichDocument,reference:string|null=null):SourceDescription=>({document,files:file(reference)});
// Documents are compared by their full Markdown form, which keeps marks, links, code, lists and embedded file ids.
const form=(document:RichDocument|undefined)=>documentToMarkdown(document!,{media:id=>({name:id,url:'attachment:'+id})});
const refusesFile=(write:()=>unknown)=>assert.throws(write,(error:unknown)=>error instanceof SourceFailure &&
  error.reason==='invalid-response' && error.detail==='description:unmapped-file','a Taskcup file the source does not hold is refused');

type Case={name:string;write:(description:SourceDescription)=>string;read:(written:string)=>SourceText;reference?:string;markup:RegExp[]};
const markdownMarkup=[/\*\*Сверить\*\*/u,/\[спеку\]\(https:\/\/docs\.example\/spec\)/u,/`код`/u,/^- первый$/mu,/^```typescript$/mu];
const projectKey='WH';
const cases:Case[]=[
  {name:'GitHub',write:githubBody,read:githubText,markup:markdownMarkup},
  {name:'GitLab',write:gitlabDescription,reference:'0a1b2c3d4e5f60718293a4b5c6d7e8f9',markup:[...markdownMarkup,/!\[скан\]\(\/uploads\/0a1b2c3d4e5f60718293a4b5c6d7e8f9\/scan\.png\)/u],
    read:written=>convertMarkdown(written,{projectId:'7',baseUrl:'https://gitlab.example',webUrl:'https://gitlab.example/wh/app',issueKey:projectKey+'-1',
      files:new Map([['0a1b2c3d4e5f60718293a4b5c6d7e8f9',scan]])})},
  {name:'Linear',write:linearDescription,read:written=>linearText(written,{projectKey,baseUrl:'https://linear.app/wh',isUpload:()=>false}),markup:markdownMarkup},
  {name:'YouTrack',write:youtrackDescription,reference:'scan.png',markup:[...markdownMarkup,/!\[скан\]\(scan\.png\)/u],
    read:written=>youtrackText(written,{projectKey,attachments:new Map([['scan.png',scan]])})},
  {name:'Azure DevOps',reference:'c9f3a1d2-4b5e-4f60-8a7b-9c0d1e2f3a4b',write:description=>azureDescription(description,'https://dev.azure.com/wh'),
    markup:[/<strong>Сверить<\/strong>/u,/href="https:\/\/docs\.example\/spec"/u,/<ul>/u,/<pre/u,
      /<img src="https:\/\/dev\.azure\.com\/wh\/_apis\/wit\/attachments\/c9f3a1d2-4b5e-4f60-8a7b-9c0d1e2f3a4b\?fileName=scan\.png"/u],
    read:written=>convertAzureHtml(written,{projectKey,baseUrl:'https://dev.azure.com/wh',attachments:new Map([['c9f3a1d2-4b5e-4f60-8a7b-9c0d1e2f3a4b',scan]])})},
  {name:'Azure DevOps Markdown',reference:'c9f3a1d2-4b5e-4f60-8a7b-9c0d1e2f3a4b',write:description=>azureMarkdown(description,'https://dev.azure.com/wh'),
    markup:[...markdownMarkup,/!\[скан\]\(https:\/\/dev\.azure\.com\/wh\/_apis\/wit\/attachments\/c9f3a1d2-4b5e-4f60-8a7b-9c0d1e2f3a4b\?fileName=scan\.png\)/u],
    read:written=>convertWorkItemText({fields:{'System.Description':written},multilineFieldsFormat:{'System.Description':'markdown'}},
      {projectKey,baseUrl:'https://dev.azure.com/wh',attachments:new Map([['c9f3a1d2-4b5e-4f60-8a7b-9c0d1e2f3a4b',scan]])})},
  {name:'Trello',write:description=>framedMarkdown(description,[],[]),read:written=>trelloText(written),markup:markdownMarkup},
  {name:'ClickUp',write:description=>framedMarkdown(description,[],[]),read:written=>clickUpDescription(written,null,[]),markup:markdownMarkup},
];

for (const {name,write,read,reference,markup} of cases) {
  test(name+' receives a Taskcup description in its own markup and reads the same document back',()=>{
    const document=reference?withImage:formatted;
    const written=write(described(document,reference??null));
    for (const pattern of markup) assert.match(written,pattern);
    assert.doesNotMatch(written,/\/api\/issues\/|@\[/u,'no Taskcup address reaches the source');
    assert.equal(form(read(written).document),form(document));
    if (!reference) refusesFile(()=>write(described(withImage)));
  });
}

test('Azure DevOps shows a picture inside a sentence as a picture, not as a link to a file',()=>{
  const reference='c9f3a1d2-4b5e-4f60-8a7b-9c0d1e2f3a4b',context={projectKey,baseUrl:'https://dev.azure.com/wh',attachments:new Map([[reference,scan]])};
  const document:RichDocument={...formatted,content:[{type:'paragraph',content:[{type:'text',text:'План '},{type:'mediaInline',attrs:{type:'file',id:scan}}]}]};
  const written=azureDescription(described(document,reference),context.baseUrl);
  assert.match(written,/^<p>План <img src="https:[^"]+\/_apis\/wit\/attachments\/c9f3a1d2-4b5e-4f60-8a7b-9c0d1e2f3a4b\?fileName=scan\.png" alt="scan\.png"><\/p>$/u);
  assert.equal(form(convertAzureHtml(written,context).document),form(document));
});

test('Redmine receives Markdown or Textile by the site format and embeds an attached file by its name',()=>{
  const markdown=redmineDescription(described(withImage),'markdown');
  for (const pattern of [...markdownMarkup,/!\[скан\]\(scan\.png\)/u]) assert.match(markdown,pattern);
  assert.equal(form(redmineText(redmineDescription(described(formatted),'markdown')).document),form(formatted));
  const textile=redmineDescription(described(withImage),'textile');
  for (const pattern of [/\*Сверить\*/u,/"спеку":https:\/\/docs\.example\/spec/u,/@код@/u,/^\* первый$/mu,/<pre><code class="typescript">/u,/^!scan\.png\(скан\)!$/mu])
    assert.match(textile,pattern);
  assert.doesNotMatch(markdown+textile,/\/api\/issues\//u);
  assert.throws(()=>redmineDescription(described(formatted),undefined),(error:unknown)=>error instanceof SourceFailure &&
    error.detail==='description:unknown-format','formatted text is not written without knowing the site format');
  assert.equal(redmineDescription(described(markdownToDocument('Сверить накладные')),undefined),'Сверить накладные',
    'text without formatting reads the same in both formats');
});

test('Asana receives its rich text XML and refuses a file it cannot embed',()=>{
  const notes=asanaNotes(described(formatted));
  for (const pattern of [/^<body>/u,/<strong>Сверить<\/strong>/u,/<a href="https:\/\/docs\.example\/spec">спеку<\/a>/u,/<code>код<\/code>/u,/<ul><li>первый<\/li>/u,/<pre/u])
    assert.match(notes,pattern);
  assert.equal(convertAsanaText(notes,null,{projectKey,baseUrl:'https://app.asana.com'}).text,documentToText(formatted));
  refusesFile(()=>asanaNotes(described(withImage)));
});

test('monday.com long text receives the text Taskcup shows and refuses a file it cannot hold',()=>{
  const written=mondayLongText(described(formatted));
  assert.deepEqual(written,{text:documentToText(formatted)});
  assert.equal(plainText(written!.text).text,documentToText(formatted));
  refusesFile(()=>mondayLongText(described(withImage)));
});

// A due date is written as the previous moment moved by whole days, counted from the day the provider reads for it,
// so reading the written moment gives the new day whatever zone the reader places it in.
test('a written due date reads back as the same day for ClickUp, Trello, Azure DevOps and Asana',()=>{
  const moments=['2026-03-10T22:00:00.000Z','2026-03-10T01:30:00.000Z','2026-03-10T12:00:00.000Z','2026-03-31T23:59:00.000Z'];
  const days=['2026-03-15','2026-02-28','2026-04-01'];
  const readers:[string,(moment:string)=>string][]=[['ClickUp',moment=>clickUpDueDay(Date.parse(moment),false)],
    ['ClickUp all-day',moment=>clickUpDueDay(Date.parse(moment),true)],['Trello',trelloDueDay],
    ['Azure DevOps',azureDueDay]];
  for (const [name,day] of readers) for (const previous of moments) for (const date of days)
    assert.equal(day(shiftedDue(previous,day(previous),date)),date,name+' reads '+date+' after moving '+previous);
  for (const date of days) assert.equal(azureDueDay(azureNewDue(date)),date,'Azure DevOps reads a new '+date);
  for (const date of days) assert.equal(clickUpDueDay(Date.parse(dueTime(null,date)),true),date,'ClickUp reads a new all-day '+date);
  // Asana reports the task's own day in due_on: a moment at 01:00 in UTC+3 is on the next UTC day.
  const asanaDay=(moment:string)=>new Date(Date.parse(moment)+3*3_600_000).toISOString().slice(0,10);
  for (const previous of moments) for (const date of days) {
    const written=shiftedDue(previous,asanaDueDay({due_on:asanaDay(previous),due_at:previous})!,date);
    assert.equal(asanaDay(written),date,'Asana shows '+date+' after moving '+previous);
  }
});
