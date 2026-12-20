import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import type {RichDocument} from '@taskcup/shared';
import type {SourceIssueIdentity,SourcePatch,SourceProject,SourceRenderContext} from '../src/modules/peer-sync/project-source';
import {sourceIssue} from './fixtures/project-sync-pass';
import {connected,trackers,type Remote} from './fixtures/source-trackers';
import {twoWay,WritingSource} from './fixtures/source-writeback';
import {until,withWebhookEnv} from './fixtures/webhooks';
import {response} from './issues-fixture';

type Origin=Awaited<ReturnType<typeof connected>>;

// One issue read from a tracker and written to it through the tracker's own connection.
class TrackerIssue extends WritingSource {
  origin!:Origin;
  remoteIssue!:Remote;
  private description={text:'',warnings:[]} as Awaited<ReturnType<TrackerIssue['readIssue']>>['description'];
  titles:string[]=[];
  // What a person changes in the tracker after it took a description and before Taskcup reads it back.
  meanwhile?:()=>Promise<void>;
  override issue=(number:number)=>({...sourceIssue(number),...this.titles.length&&{title:this.titles.at(-1)!},description:this.description});
  private async read(context:SourceRenderContext) {
    const found=await this.origin.readIssue!(this.remoteIssue.project,this.remoteIssue.issue,context);
    if (found.availability!=='available') throw Error('expected an available issue');
    return found;
  }
  async refresh() {
    const {description,merge}=await this.read({projectKey:this.remoteIssue.project.key,merging:true});
    this.description=description;
    return merge!.source.text;
  }
  override async readIssue(_project:SourceProject,issue:SourceIssueIdentity,context:SourceRenderContext={projectKey:'SHOP'}):
    Promise<ReturnType<typeof sourceIssue> & Pick<Awaited<ReturnType<TrackerIssue['read']>>,'merge'>> {
    const {description,merge}=await this.read({...context,projectKey:this.remoteIssue.project.key}),base=sourceIssue(Number(issue.key.split('-')[1]));
    return {...base,title:this.titles.at(-1)??base.title,description,...merge&&{merge}};
  }
  override async writeBack(_project:SourceProject,_issue:SourceIssueIdentity,patch:SourcePatch,revision?:string) {
    const reply=await this.origin.writeBack!(this.remoteIssue.project,this.remoteIssue.issue,patch,revision);
    if (patch.title) this.titles.push(patch.title);
    const meanwhile=patch.description && this.meanwhile;
    if (meanwhile) {
      this.meanwhile=undefined;
      await meanwhile();
    }
    return reply;
  }
}

const paragraph=(text:string):RichDocument['content'][number]=>({type:'paragraph',content:[{type:'text',text}]});

async function written(t:TestContext,setup:(t:TestContext)=>Promise<Remote>,provider:string,before:string,...extra:RichDocument['content']) {
  withWebhookEnv(t);
  const source=new TrackerIssue(1),remote=source.remoteIssue=await setup(t);
  remote.store(before);
  const f=await twoWay(t,1,source,async app=>{
    source.origin=await connected(app,provider,remote);
    await source.refresh();
  });
  const change=async(title:string,edit:(content:RichDocument['content'])=>RichDocument['content'])=>{
    const {rows:[row]}=await f.db.pool.query<{document:RichDocument}>(`SELECT i.description_doc AS document FROM issues i JOIN projects p ON p.id=i.project_id
      WHERE p.key='SHOP' AND i.number=1`);
    const description:RichDocument={...row!.document,content:edit(row!.document.content)};
    const {descriptionVersion}=await response<{descriptionVersion:number}>(await f.request(f.admin,'/issues/SHOP-1'),200);
    await response(await f.request(f.admin,'/issues/SHOP-1','PATCH',{description,descriptionVersion,title}),200);
    await until(async()=>source.titles.includes(title) && (await f.issueRow()).parked || undefined,'the title did not reach the tracker',20_000);
    await f.idle();
  };
  // A card shows its checklists after its own text, so a new paragraph goes after the first one.
  const append=(text:string,title:string,...more:RichDocument['content'])=>change(title,content=>[...content.slice(0,1),paragraph(text),...more,...content.slice(1)]);
  await append('Retest scheduled','First local title',...extra);
  const raw=await source.refresh();
  assert.match(raw,/Retest scheduled/u,'the tracker took the first description');
  const edited=(edit:(raw:string)=>string)=>{
    source.meanwhile=async()=>{
      remote.store(edit(await source.refresh()));
      await source.refresh();
    };
  };
  return {...f,source,remote,change,append,raw,edited};
}

// What people add to a description in the tracker after Taskcup wrote it, and no copy in Taskcup shows.
type Addition=[name:string,change:(raw:string)=>string,mark:RegExp];
const around=(open:string,close:string)=>(raw:string)=>raw.replace('cooling',open+'cooling'+close);
const htmlText='<p>Inspect the cooling unit</p><table><tbody><tr><th>Unit</th></tr><tr><td>Pump</td></tr></tbody></table>';
const htmlAdditions:Addition[]=[
  ['a title of a table',raw=>raw.replace(/<table[^>]*>/u,'$&<caption>Mandatory thresholds</caption>'),/<caption>Mandatory thresholds<\/caption>/u],
  ['a person',around('<a href="#" data-vss-mention="version:2.0,5b0c6d6e-2f4a-4c39-9a7e-0d7c4b1e9a10">','</a>'),/data-vss-mention/u],
  ['a nested element',around('<em><abbr title="Closed loop">','</abbr></em>'),/<abbr title="Closed loop">/u],
];
const markdownText='Inspect the cooling unit\n\n- Pump';
const markdownAdditions:Addition[]=[
  ['a link with a title',around('[','](docs/guide.md "Closed loop")'),/\(docs\/guide\.md "Closed loop"\)/u],
  ['a person',raw=>raw+'\n\n@<5B0C6D6E-2F4A-4C39-9A7E-0D7C4B1E9A10>',/@<5B0C6D6E-/u],
  ['a nested element',around('*<kbd title="Closed loop">','</kbd>*'),/<kbd title="Closed loop">/u],
];
const started:Record<string,[string,Addition[]]>={
  asana:['<body>Inspect the cooling unit\n<table><tr><td>Pump</td></tr></table></body>',[
    ['a title of an embedded page',raw=>raw.replace('</body>','<object type="application/vnd.asana.external_media" data="https://video.example/1"></object></body>'),/video\.example/u],
    ['a person',around('<a href="https://app.asana.com/0/12/list" data-asana-gid="12" data-asana-type="user">','</a>'),/data-asana-type="user"/u],
    ['a nested element',around('<strong><mark>','</mark></strong>'),/<mark>/u]]],
  'azure-devops':[htmlText,htmlAdditions],
  redmine:['h2. Pump\n\nInspect the cooling unit',[
    ['a link to a page',around('"','":docs/guide'),/"cooling":docs\/guide/u],
    ['a person',raw=>raw+'\n\nuser:"dana"',/user:"dana"/u],
    ['a nested element',around('*%{color:red}','%*'),/%\{color:red\}/u]]],
};

const markdownItem=(setup:(t:TestContext)=>Promise<Remote>)=>async(t:TestContext)=>{
  const remote=await setup(t);
  return {...remote,store:(text:string)=>remote.store(text,'markdown')};
};
const everywhere=[...Object.entries(trackers).map(([provider,{setup}])=>[provider,provider,setup] as const),
  ['azure-devops in Markdown','azure-devops',markdownItem(trackers['azure-devops']!.setup)] as const];
for (const [name,provider,setup] of everywhere) {
  const before=provider==='monday'?'Inspect the cooling unit\nPump':(started[name]??[markdownText])[0];
  test(name+' keeps words written there between the Taskcup write and its confirmation',async t=>{
    const f=await written(t,setup,provider,before);
    f.edited(raw=>raw.replace('cooling unit','cooling unit with the night crew'));
    await f.append('Retest completed','Second local title');
    assert.match((await f.issueRow()).description,/with the night crew/u,'the source edit reaches Taskcup');
    await f.append('Retest accepted','Third local title');
    const raw=await f.source.refresh();
    assert.match(raw,/with the night crew/u);
    assert.match(raw,/Retest accepted/u);
    assert.deepEqual((await f.conflicts()).filter(row=>row.winner==='taskcup'),[],'nothing in the source was replaced');
  });
  test(name+' keeps a title written there between the Taskcup write and its confirmation',async t=>{
    const f=await written(t,setup,provider,before);
    f.source.meanwhile=async()=>{
      f.source.titles.push('Title of the night crew');
      f.remote.store(await f.source.refresh());
    };
    await f.append('Retest completed','Second local title');
    assert.equal((await f.issueRow()).title,'Title of the night crew');
    assert.equal(f.source.titles.at(-1),'Title of the night crew');
  });
}

// Monday keeps plain text, which a copy shows whole.
const sources=Object.entries(trackers).filter(([provider])=>provider!=='monday').map(([provider,{setup}])=>[provider,provider,setup] as const)
  .concat([['azure-devops in Markdown','azure-devops',markdownItem(trackers['azure-devops']!.setup)]]);
for (const [name,provider,setup] of sources) {
  const [before,additions]=started[name]??[markdownText,markdownAdditions];
  for (const [addition,change,mark] of additions) test(name+' keeps '+addition+' added there after Taskcup wrote the description',async t=>{
    const f=await written(t,setup,provider,before);
    const changed=change(f.raw);
    assert.match(changed,mark);
    f.remote.store(changed);
    await f.source.refresh();
    await f.append('Retest completed','Second local title');
    assert.match(await f.source.refresh(),mark);
    assert.equal(await f.reported(),true,'the report names the description that was not sent');
  });
  for (const [addition,change,mark] of additions) test(name+' keeps '+addition+' added there between the Taskcup write and its confirmation',async t=>{
    const f=await written(t,setup,provider,before);
    f.edited(change);
    await f.append('Retest completed','Second local title');
    assert.match(await f.source.refresh(),mark);
    await f.append('Retest accepted','Third local title');
    assert.match(await f.source.refresh(),mark);
    assert.equal(await f.reported(),true,'the report names the description that was not sent');
  });
  test(name+' takes the next edit when only Taskcup wrote the description',async t=>{
    const f=await written(t,setup,provider,before);
    await f.append('Retest completed','Second local title');
    assert.match(await f.source.refresh(),/Retest completed/u);
    assert.equal(await f.reported(),false);
  });
}

// Azure shows the summary of a collapsed section, and no copy of it in Taskcup does.
const collapsed:RichDocument['content'][number]={type:'expand',attrs:{title:'Readings'},content:[paragraph('Pressure 4 bar')]};
for (const release of ['this release','a release that kept no source text']) {
  test('a collapsed section Taskcup wrote to Azure holds back neither the next edit nor its removal, with a record of '+release,async t=>{
    const f=await written(t,trackers['azure-devops']!.setup,'azure-devops',htmlText,collapsed);
    assert.match(f.raw,/<details/u);
    if (release!=='this release') await f.db.pool.query("UPDATE peer_sync_bindings SET baseline=baseline-'markup'");
    await f.append('Retest completed','Second local title');
    assert.match(await f.source.refresh(),/Retest completed[\s\S]*<details/u);
    await f.change('Third local title',content=>content.filter(block=>block.type!=='expand'));
    assert.doesNotMatch(await f.source.refresh(),/<details/u);
    assert.equal(await f.reported(),false);
  });
}

// The same words as Taskcup has, in formatting people gave them in the source.
const ownFormatting:Record<string,(raw:string)=>string>={
  'azure-devops':raw=>raw.replace(/<p>Retest scheduled<\/p>/u,'<div><b>Retest completed</b></div>$&'),
  redmine:raw=>raw.replace('Retest scheduled','*Retest completed*\n\nRetest scheduled'),
};
for (const [provider,format] of Object.entries(ownFormatting)) test(provider+' keeps its formatting of a description that is no longer disputed',async t=>{
  const [before,[[,change]]]=started[provider] as [string,[Addition]];
  const f=await written(t,trackers[provider]!.setup,provider,before);
  const disputed=async()=>(await f.db.pool.query(`SELECT FROM peer_project_reports WHERE reason='conflict' AND 'description'=ANY(warning_codes)`)).rowCount===1;
  const arrives=async(raw:string)=>{
    f.remote.store(raw);
    await f.source.refresh();
    f.source.changeItems=[{...f.source.issue(1),updated:new Date().toISOString()}];
    await f.wake();
    await f.idle();
    f.source.changeItems=[];
  };
  f.remote.store(change(f.raw));
  await f.source.refresh();
  await f.append('Retest completed','Second local title');
  assert.equal(await f.reported(),true,'the source keeps what only it has');
  await arrives(change(f.raw).replace('cooling','heating'));
  assert.equal(await disputed(),true);

  const agreed=format(f.raw);
  assert.notEqual(agreed,f.raw);
  await arrives(agreed);
  assert.equal(await disputed(),false);
  await f.patch('/issues/SHOP-1',{title:'Third local title'});
  await until(async()=>f.source.titles.includes('Third local title')||undefined,'the title did not reach the tracker',20_000);
  await f.idle();
  assert.equal(await f.source.refresh(),agreed,'the description is not sent back');
  assert.equal(await f.reported(),false);
  await f.append('Retest accepted','Fourth local title');
  assert.match(await f.source.refresh(),/Retest accepted/u,'the next edit of the description is sent');
});
