import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {confirmedMissing} from '../src/modules/peer-sync/project-audience';
import type {ProjectSource,SourceIssueIdentity,SourceProject} from '../src/modules/peer-sync/project-source';
import {directSource,project as azureProject} from './fixtures/azure-devops-transfer';
import {publicNote,redmineFixture,sourceProject as redmineProject} from './fixtures/project-source-redmine';
import {comment,day,directYouTrack,project as youtrackProject,workItem,youtrackIssue} from './fixtures/project-source-youtrack';
import {connected} from './fixtures/source-trackers';
import {withWebhookEnv} from './fixtures/webhooks';
import {issueFixture} from './issues-fixture';

type Kind='comment'|'worklog';
type Case={source:ProjectSource;project:SourceProject;issue:SourceIssueIdentity;id:string;show:(shown:boolean)=>void};
const cases:[name:string,kind:Kind,setup:(t:TestContext)=>Promise<Case>][]=[
  ['Azure DevOps','comment',async t=>{
    const f=await directSource(t),rows=[...f.state.comments];
    return {source:f.source,project:azureProject,issue:{id:'102',key:'FF-102'},id:'44',show:shown=>{f.state.comments.splice(0,f.state.comments.length,...shown?rows:rows.slice(1));}};
  }],
  ...(['comment','worklog'] as const).map((kind):typeof cases[number]=>['Redmine',kind,async t=>{
    withWebhookEnv(t);
    const {state,base}=await redmineFixture(t),{app}=await issueFixture(t),issue={id:'101',key:'WO-101'};
    const source=await connected(app,'redmine',{base,project:redmineProject,issue,credential:{kind:'token',token:'fixture-key'} as never,store:()=>{}});
    return {source,project:redmineProject,issue,id:kind==='comment'?String(publicNote.id):'41',show:shown=>{
      if (kind==='comment') state.edits.set(101,shown?{}:{journals:[]});
      else if (shown) state.deletedEntries.delete(41);
      else state.deletedEntries.add(41);
    }};
  }]),
  ...(['comment','worklog'] as const).map((kind):typeof cases[number]=>['YouTrack',kind,async t=>{
    const {source,tracker}=await directYouTrack(t,{issues:[youtrackIssue(2,{description:'Count the stock'})]});
    const issue={id:'2-42',key:'WH-2'};
    return {source:tracker,project:{id:youtrackProject.id,key:'WH',name:youtrackProject.name},issue,id:kind==='comment'?'4-1':'136-1',show:shown=>{
      if (kind==='comment') source.comments.set(issue.id,shown?[comment('4-1','First shelf counted',day(2))]:[]);
      else source.workItems.set(issue.id,shown?[workItem('136-1',30,day(2),'First shelf')]:[]);
    }};
  }]),
];
for (const [name,kind,setup] of cases) test(name+' is asked again about a '+kind+' before Taskcup removes it',async t=>{
  const {source,project,issue,id,show}=await setup(t),context={projectKey:project.key};
  const listed=async()=>(await source.details(project,issue,kind,null,context)).items.some(item=>item.id===id);
  show(true);
  assert.equal(await listed(),true);
  show(false);
  assert.equal(await listed(),false);
  assert.deepEqual([...await confirmedMissing(source,project,issue,kind,[id],context)],[id]);
  show(true);
  assert.deepEqual([...await confirmedMissing(source,project,issue,kind,[id],context)],[],'the record is back since the list was read');
});
