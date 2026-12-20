import {z} from 'zod';
import {SourceFailure,type ProjectSource} from '../project-source';
import type {PeerSyncStore,StoredCredential,SyncSite} from '../sync-store';
import {connection,LinearClient,linearAuthorization,linearId,nextCursor,pageInfoFields} from './linear-http';
import {linearDetails,readLinearAttachment} from './linear-details';
import {linearEnvironment,refreshLinearStatuses} from './linear-environment';
import {linearCutoverIssueIds,linearIssuePage,linearPeople,readLinearIssue} from './linear-issues';
import {linearWritableFields,writeLinearIssue} from './linear-writeback';

// https://linear.app/developers/rate-limiting: 2500 requests an hour.
const previewRequests=75;
const teamsQuery=`query LinearTeams($after: String) { teams(first: 50, after: $after) { nodes { id key name } ${pageInfoFields} } }`;
const team=z.object({id:linearId,key:z.string().min(1).max(250),name:z.string().min(1).max(255).regex(/^[^\0\p{Cc}]+$/u)});

export async function connectLinearProjectSource(store:PeerSyncStore,site:SyncSite,credential:StoredCredential|undefined,
  signal:AbortSignal):Promise<ProjectSource> {
  if (site.provider!=='linear') throw new SourceFailure('unavailable');
  const client=new LinearClient(store,linearAuthorization(credential),signal);
  const context=<T extends object>(value:T)=>({...value,baseUrl:site.baseUrl});
  return {
    capabilities:{changes:'cursor',webhooks:false,writeBack:'source',writableFields:linearWritableFields,issueParticipants:true,
      environment:['statuses','types','fields','versions','components','sprints']},
    limitPreview:()=>client.requests.limit(previewRequests),
    accessUnmarked:async()=>true,
    environment:project=>linearEnvironment(client,project),
    refreshEnvironmentOnEmptyDelta:(project,current)=>refreshLinearStatuses(client,project,current),
    async projects(cursor) {
      const page=await client.query(teamsQuery,{after:cursor},z.object({teams:connection(team)}),cursor!==null);
      return {items:page.teams.nodes,next:nextCursor(page.teams.pageInfo,cursor)};
    },
    issues:(project,cursor,options)=>linearIssuePage(client,project,cursor,context(options),false),
    changes:(project,cursor,options)=>linearIssuePage(client,project,cursor,context(options),true),
    readIssue:(project,issue,options)=>readLinearIssue(client,project,issue,context(options)),
    writeBack:(_project,issue,patch)=>writeLinearIssue(client,issue,patch),
    cutoverIssueIds:project=>linearCutoverIssueIds(client,project),
    details:(project,issue,kind,cursor,options)=>linearDetails(client,project,issue,kind,cursor,context(options)),
    people:(project,cursor)=>linearPeople(client,project,cursor),
    attachment:(project,issue,id,maxBytes,onReference)=>readLinearAttachment(client,project,issue,id,maxBytes,onReference),
  };
}
