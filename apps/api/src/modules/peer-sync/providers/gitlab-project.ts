import {SourceFailure,type ProjectSource,type SourceAttachmentBatch} from '../project-source';
import type {PeerSyncStore,StoredCredential,SyncSite} from '../sync-store';
import {GitLabClient} from './gitlab-project-http';
import {listProjects,projectDirectory,projectMembers} from './gitlab-project-scope';
import {gitlabEnvironment} from './gitlab-project-environment';
import {gitlabCutoverIssueIds,readGitLabIssue,searchIssues,type GitLabSource} from './gitlab-project-issues';
import {gitlabDetailPage,gitlabHiddenDetailIds} from './gitlab-project-details';
import {beginGitLabAttachments,gitlabAttachmentBatch,readGitLabAttachment} from './gitlab-project-attachments';
import {checkGitLabWriteAccess,gitlabWritableFields,writeGitLabIssue} from './gitlab-writeback';

// GitLab.com and self-managed instances share the REST v4 and GraphQL APIs under the site address.
export async function connectGitLabProjectSource(store:PeerSyncStore,site:SyncSite,credential:StoredCredential|undefined,
  signal:AbortSignal):Promise<ProjectSource> {
  if (site.provider!=='gitlab') throw new SourceFailure('unavailable');
  if (credential?.kind!=='token' || credential.email || credential.cloudId) throw new SourceFailure('authorization');
  const client=new GitLabClient(site,store,credential.token,signal);
  const source:GitLabSource={client,directory:projectDirectory(client)};
  return {
    capabilities:{changes:'cursor',webhooks:false,writeBack:'source',writableFields:gitlabWritableFields,issueParticipants:true,
      environment:['statuses','types','fields','versions','sprints']},
    environment:project=>gitlabEnvironment(client,project),
    projects:cursor=>listProjects(client,cursor),
    issues:(project,cursor,context)=>searchIssues(source,project,cursor,context,false),
    changes:(project,cursor,context)=>searchIssues(source,project,cursor,context,true),
    readIssue:(project,issue,context)=>readGitLabIssue(source,project,issue,context),
    checkWriteAccess:project=>checkGitLabWriteAccess(client,project),
    writeBack:(project,issue,patch)=>writeGitLabIssue(client,project,issue,patch),
    cutoverIssueIds:project=>gitlabCutoverIssueIds(source,project),
    hiddenDetailIds:(project,issue,kind,ids)=>gitlabHiddenDetailIds(source,project,issue,kind,ids),
    async details(project,issue,kind,cursor,context) {
      let attachmentBatch:SourceAttachmentBatch|undefined;
      const page=await gitlabDetailPage(source,project,issue,kind,cursor,context,inventory=>{
        attachmentBatch=gitlabAttachmentBatch(source,project,issue,inventory);
      });
      return {...page,...attachmentBatch&&{attachmentBatch}};
    },
    people:(project,cursor)=>projectMembers(client,project,cursor),
    beginAttachments:(project,issue)=>beginGitLabAttachments(source,project,issue),
    attachment:(project,issue,id,maxBytes,onReference)=>readGitLabAttachment(source,project,issue,id,maxBytes,onReference),
  };
}
