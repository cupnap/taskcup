import {randomUUID} from 'node:crypto';
import type {TestContext} from 'node:test';
import type {SourceIssueIdentity,SourceProject} from '../../src/modules/peer-sync/project-source';
import {ProjectSourceRegistry} from '../../src/modules/peer-sync/providers/project-registry';
import type {Config,StoredCredential,SyncSite} from '../../src/modules/peer-sync/sync-store';
import type {issueFixture} from '../issues-fixture';
import {asanaProjectFixture,ship,sourceProject as asanaProject} from './project-source-asana';
import {azureDevOpsFixture,azureProject,token as azureToken} from './project-source-azure-devops';
import {clickUpFixture,ids as clickUpIds,remoteProject,token as clickUpToken} from './project-source-clickup';
import {githubFixture,project as repository,token as githubToken} from './project-source-github';
import {gitlabProjectFixture,sourceProject as gitlabProject} from './project-source-gitlab';
import {linearFixture,team,token as linearToken} from './project-source-linear';
import {board as mondayBoard,boardKey as mondayKey,ids as mondayIds,keys as mondayKeys,mondayFixture} from './project-source-monday';
import {redmineFixture,sourceProject as redmineProject} from './project-source-redmine';
import {apiKey,board,boardKey,token as trelloToken,trelloFixture} from './project-source-trello';
import {project as youtrackProject,youtrackFixture,youtrackIssue,type YouTrackSource} from './project-source-youtrack';

// One connection of every tracker that takes Taskcup edits, with an issue whose description can be set.
export type Remote={base:string;project:SourceProject;issue:SourceIssueIdentity;credential?:StoredCredential;store:(text:string,format?:'markdown')=>void};
// Each tracker stores the description in its own markup. Taskcup has no copy of the picture; `kept` reads back whole.
type Case={setup:(t:TestContext)=>Promise<Remote>;picture?:string;kept:string};
const token=(value:string):StoredCredential=>({kind:'token',token:value} as StoredCredential);
const markdown='**Count** the stock\n\n- first shelf\n- second shelf\n\nSee the [guide](https://docs.example/guide).\n\n```ts\nconst shelves = 2;\n```';
const picture='Count the stock\n\n![shelf plan](https://files.example/plan.png)\n\nthen report';
export const trackers:Record<string,Case>={
  asana:{picture:'<body>Count the stock\n<img data-asana-gid="1200000000000999" src="https://files.example/plan.png" alt="shelf plan">then report</body>',
    kept:'<body><strong>Count</strong> the stock\n<ul><li>first shelf</li></ul>See the <a href="https://docs.example/guide">guide</a></body>',
    setup:async t=>{
      const {base,state}=await asanaProjectFixture(t);
      return {base,project:asanaProject,issue:{id:ship.gid,key:asanaProject.key+'_'+ship.gid+'-1'},
        store:html_notes=>{state.tasks=state.tasks.map(row=>row.gid===ship.gid?{...row,html_notes}:row);}};
    }},
  'azure-devops':{picture:'<div>Count the stock <img src="https://files.example/plan.png" alt="shelf plan"></div><div>then report</div>',
    kept:'<div><b>Count</b> the <span style="color:red;">stock</span></div><ul><li>first shelf</li></ul><p>See the <a href="https://docs.example/guide">guide</a></p>',
    setup:async t=>{
      const {base,state}=await azureDevOpsFixture(t);
      return {base,project:{id:azureProject.id,key:'FF',name:azureProject.name},issue:{id:'102',key:'FF-102'},credential:token(azureToken),
        store:(text,format)=>{
          const item=state.items.find(row=>row.id===102)!;
          item.fields['System.Description']=text;
          item.fields['System.Rev']=++item.rev;
          if (format) item.multilineFieldsFormat={'System.Description':format};
        }};
    }},
  clickup:{picture,kept:markdown,setup:async t=>{
    const {origin,state}=await clickUpFixture(t);
    return {base:origin,project:{id:remoteProject,key:'PR',name:'Product'},issue:{id:clickUpIds.other,key:'CU-'+clickUpIds.other},credential:token(clickUpToken),
      store:markdown_description=>{state.edits.set(clickUpIds.other,{markdown_description});}};
  }},
  github:{picture,kept:markdown,setup:async t=>{
    const {api,state}=await githubFixture(t);
    return {base:api,project:repository,issue:{id:'2',key:'WAREHOUSE-2'},credential:token(githubToken),
      store:text=>{state.drafts.find(draft=>draft.number===2)!.body=text;}};
  }},
  gitlab:{picture:'Count the stock\n\n![shelf plan](/uploads/0a1b2c3d4e5f60718293a4b5c6d7e8f9/plan.png)',kept:markdown,setup:async t=>{
    const {base,state}=await gitlabProjectFixture(t);
    return {base,project:gitlabProject,issue:{id:'502',key:'WAREHOUSE-2'},credential:token('gitlab-read-api'),
      store:description=>{state.issues.find(row=>row.id===502)!.description=description;}};
  }},
  linear:{picture,kept:markdown,setup:async t=>{
    const {state}=await linearFixture(t);
    return {base:'https://linear.app/acme',project:team,issue:{id:'issue-3',key:'DOCK-3'},credential:token(linearToken),
      store:description=>{state.nodes.get('issue-3')!.description=description;}};
  }},
  // A long text column holds plain text, so it has no pictures to lose.
  monday:{kept:'Count the stock\nthen report',setup:async t=>{
    const {base,state}=await mondayFixture(t);
    return {base,project:{id:mondayBoard.id,key:mondayKey,name:mondayBoard.name},issue:{id:mondayIds.press,key:mondayKeys.press},credential:token('monday-fixture'),
      store:text=>{state.pressText=text;}};
  }},
  redmine:{picture:'h2. Count the stock\n\n!plan.png(shelf plan)!\n\n* then report',
    kept:'h2. Count\n\n* first *shelf*\n* second shelf\n\n# then _report_',setup:async t=>{
    const {base,state}=await redmineFixture(t);
    return {base,project:redmineProject,issue:{id:'102',key:'WO-102'},credential:token('fixture-key'),
      store:description=>{state.edits.set(102,{description});}};
  }},
  trello:{picture,kept:markdown,setup:async t=>{
    const {origin,state}=await trelloFixture(t);
    return {base:origin,project:{id:board.id,key:boardKey,name:board.name},issue:{id:state.cards[0]!.id,key:boardKey+'-1'},
      credential:{kind:'token',token:trelloToken,apiKey} as StoredCredential,store:desc=>{state.cards[0]!.desc=desc;}};
  }},
  youtrack:{picture:'Count the stock\n\n![shelf plan](plan.png){width=70%}\n\nthen report',kept:markdown,setup:async t=>{
    const task=youtrackIssue(2,{description:''});
    const remote:YouTrackSource={issues:[task],comments:new Map(),workItems:new Map(),attachments:new Map(),files:new Map(),sprintIssues:[],status:200,calls:[],writes:[]};
    return {base:await youtrackFixture(t,remote),project:{id:youtrackProject.id,key:'WH',name:youtrackProject.name},issue:{id:'2-42',key:'WH-2'},credential:token('perm:warehouse.reader'),
      store:description=>{task.description=description;}};
  }},
};

type App=Awaited<ReturnType<typeof issueFixture>>['app'];
export function connected(app:App,provider:string,{base,credential=token('fixture-token')}:Remote) {
  const site:SyncSite={id:randomUUID(),projectId:randomUUID(),baseUrl:base,provider:provider as SyncSite['provider'],version:1,available:true,oauthPeerId:null};
  return app.get(ProjectSourceRegistry).connect(site,{} as Config,credential,new AbortController().signal);
}
