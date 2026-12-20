import {SourceFailure,type ProjectSource,type SourceProject} from '../project-source';
import type {PeerSyncStore,StoredCredential,SyncSite} from '../sync-store';
import {nextOffset,offset} from './source-http';
import {youtrackDetails,readYouTrackAttachment} from './youtrack-details';
import {youtrackEnvironment} from './youtrack-environment';
import {projectFields,projectShape,YouTrackClient} from './youtrack-http';
import {readYouTrackIssue,searchIssues,youtrackPeople,type YouTrackSession} from './youtrack-issues';
import {sprintMembership,type SprintMembership} from './youtrack-sprints';
import {writeYouTrackIssue,youtrackWritableFields} from './youtrack-writeback';

export async function connectYouTrackProjectSource(store:PeerSyncStore,site:SyncSite,credential:StoredCredential|undefined,
  signal:AbortSignal):Promise<ProjectSource> {
  if (site.provider!=='youtrack') throw new SourceFailure('unavailable');
  if (credential?.kind!=='token' || credential.email || credential.cloudId) throw new SourceFailure('authorization');
  const client=new YouTrackClient(store,site,credential.token,signal);
  const memberships=new Map<string,Promise<SprintMembership>>();
  const session:YouTrackSession={client,sprints:project=>{
    let known=memberships.get(project.id);
    if (!known) memberships.set(project.id,known=sprintMembership(client,project));
    return known;
  }};
  return {
    capabilities:{changes:'cursor',webhooks:false,writeBack:'source',writableFields:youtrackWritableFields,issueParticipants:true,
      environment:['statuses','types','fields','versions','components','sprints']},
    environment:project=>youtrackEnvironment(client,project),
    async projects(cursor) {
      const start=offset(cursor);
      const page=await client.page('admin/projects',projectFields,start,projectShape);
      const items:SourceProject[]=page.items.map(p=>({id:p.id,key:p.shortName.toUpperCase(),name:p.name}));
      return {items,next:nextOffset(start,page.rows.length,page.more)};
    },
    issues:(project,cursor,context)=>searchIssues(session,project,cursor,context,false),
    changes:(project,cursor,context)=>searchIssues(session,project,cursor,context,true),
    readIssue:(project,issue,context)=>readYouTrackIssue(session,project,issue,context),
    writeBack:(project,issue,patch)=>writeYouTrackIssue(client,project,issue,patch),
    details:(project,issue,kind,cursor,context)=>youtrackDetails(client,project,issue,kind,cursor,context),
    people:(project,cursor)=>youtrackPeople(session,project,cursor),
    attachment:(project,issue,id,maxBytes,onReference)=>readYouTrackAttachment(client,project,issue,id,maxBytes,onReference),
  };
}
