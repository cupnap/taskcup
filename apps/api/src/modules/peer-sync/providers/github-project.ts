import {z} from 'zod';
import {parseRecords} from '../project-records';
import {SourceFailure,type ProjectSource,type SourceProject} from '../project-source';
import type {PeerSyncStore,StoredCredential,SyncSite} from '../sync-store';
import {githubHiddenComments,githubDetails} from './github-details';
import {githubEnvironment} from './github-environment';
import {GitHubClient,githubPageSize,pageNumber} from './github-http';
import {githubIssueNumbers,githubPeople,readGitHubIssue,scanGitHubIssues} from './github-issues';
import {checkGitHubWriteAccess,githubWritableFields,writeGitHubIssue} from './github-writeback';
import {repositoryShape} from './github-shapes';
import {read} from './source-http';

const keyLength=10;
export function githubProjectKey(name:string) {
  const letters=name.toUpperCase().replace(/[^A-Z0-9]/gu,'');
  const key=(/^[A-Z]/u.test(letters)?letters:'GH'+letters).slice(0,keyLength);
  return key.length>=2?key:key+'GH';
}

async function repositories(client:GitHubClient,cursor:string|null) {
  const page=pageNumber(cursor);
  const params=new URLSearchParams({sort:'full_name',per_page:String(githubPageSize),page:String(page)});
  const reply=await client.get('/user/repos?'+params,cursor!==null);
  const rows=read(z.array(z.unknown()).max(githubPageSize),reply.body);
  const parsed=parseRecords(rows,raw=>read(repositoryShape,raw));
  const items:SourceProject[]=parsed.items.filter(repo=>repo.has_issues && !repo.disabled)
    .map(repo=>({id:String(repo.id),key:githubProjectKey(repo.name),name:repo.full_name}));
  return {items,problems:parsed.problems,next:reply.next && rows.length?String(page+1):null};
}

export async function connectGitHubProjectSource(store:PeerSyncStore,site:SyncSite,credential:StoredCredential|undefined,
  signal:AbortSignal):Promise<ProjectSource> {
  if (site.provider!=='github') throw new SourceFailure('unavailable');
  if (credential?.kind!=='token') throw new SourceFailure('authorization');
  const client=new GitHubClient(store,site,credential.token,signal);
  return {
    capabilities:{changes:'cursor',webhooks:false,writeBack:'source',writableFields:githubWritableFields,issueParticipants:true,
      environment:['statuses','types','versions','fields','sprints']},
    accessUnmarked:async()=>true,
    environment:project=>githubEnvironment(client,project),
    projects:cursor=>repositories(client,cursor),
    issues:(project,cursor,context)=>scanGitHubIssues(client,project,cursor,context,false),
    changes:(project,cursor,context)=>scanGitHubIssues(client,project,cursor,context,true),
    cutoverIssueIds:project=>githubIssueNumbers(client,project),
    readIssue:(project,issue,context)=>readGitHubIssue(client,project,issue,context),
    checkWriteAccess:project=>checkGitHubWriteAccess(client,project),
    writeBack:(project,issue,patch)=>writeGitHubIssue(client,project,issue,patch),
    details:(project,issue,kind,cursor)=>githubDetails(client,project,issue,kind,cursor),
    hiddenDetailIds:(project,issue,kind,ids)=>githubHiddenComments(client,project,issue,kind,ids),
    people:(project,cursor)=>githubPeople(client,project,cursor),
    async attachment() {throw new SourceFailure('unavailable');},
  };
}
