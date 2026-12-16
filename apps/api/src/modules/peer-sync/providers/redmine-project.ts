import {z} from 'zod';
import {SourceFailure,type ProjectSource,type SourceAttachmentBatch,type SourceProject} from '../project-source';
import type {PeerSyncStore,StoredCredential,SyncSite} from '../sync-store';
import {beginRedmineAttachments,readRedmineAttachment,redmineAttachmentBatch} from './redmine-attachments';
import {attachmentInventory,redmineDetails,redmineHiddenDetails} from './redmine-details';
import {redmineEnvironment,redmineFieldsUnmarked,refreshRedmineClassification} from './redmine-environment';
import {redmineHistory} from './redmine-history';
import {invalid,read,redmineId,redmineMeta,redmineName,redmineProjectKey,redmineRecords,RedmineTransport} from './redmine-http';
import {readRedmineIssue,readRedmineIssues,redmineCutoverIssueIds,redmineIssues} from './redmine-issues';
import {redminePeople} from './redmine-people';
import {checkRedmineWriteAccess,redmineWritableFields,writeRedmineIssue} from './redmine-writeback';

const pageSize=100;
// https://www.redmine.org/projects/redmine/wiki/Rest_Projects: 1 active, 5 closed, 9 archived, 10 scheduled for deletion.
const readableStatuses=new Set([1,5]);
const projectRow=z.object({id:redmineId,identifier:z.string().min(1).max(100),name:redmineName.pipe(z.string().trim().min(1)),status:z.number().int()});
const projectPage=redmineMeta.extend({projects:z.array(z.unknown())});

async function projects(transport:RedmineTransport,cursor:string|null) {
  if (cursor!==null && !/^\d{1,9}$/u.test(cursor)) throw new SourceFailure('invalid-cursor');
  const start=Number(cursor??0);
  const params=new URLSearchParams({offset:String(start),limit:String(pageSize)});
  // A disabled REST API or a key without access answers 403 for the whole site.
  const data=read(projectPage,await transport.json('/projects.json?'+params,cursor!==null,true));
  if (data.offset!==undefined && data.offset!==start) throw invalid();
  const parsed=redmineRecords(data.projects,raw=>{
    const row=read(projectRow,raw);
    return {status:row.status,project:{id:row.id,key:redmineProjectKey(row.identifier,row.id),name:row.name}};
  });
  const items:SourceProject[]=parsed.items.filter(p=>readableStatuses.has(p.status)).map(p=>p.project);
  const received=data.projects.length;
  if (!received && start<data.total_count) throw new SourceFailure('retry');
  return {items,problems:parsed.problems,next:start+received<data.total_count?String(start+received):null};
}

export async function connectRedmineProjectSource(store:PeerSyncStore,site:SyncSite,credential:StoredCredential|undefined,
  signal:AbortSignal):Promise<ProjectSource> {
  const transport=RedmineTransport.connect(store,site,credential,signal);
  return {
    capabilities:{changes:'cursor',webhooks:false,writeBack:'source',writableFields:redmineWritableFields,issueParticipants:false,
      environment:['statuses','types','fields','versions','components','history']},
    accessUnmarked:project=>redmineFieldsUnmarked(transport,project),
    environment:project=>redmineEnvironment(transport,project),
    refreshEnvironmentOnEmptyDelta:(project,current)=>refreshRedmineClassification(transport,project,current),
    history:(project,issues,cursor,environment)=>redmineHistory(transport,project,issues,cursor,environment),
    projects:cursor=>projects(transport,cursor),
    issues:(project,cursor,context)=>redmineIssues(transport,project,cursor,context,false),
    changes:(project,cursor,context)=>redmineIssues(transport,project,cursor,context,true),
    cutoverIssueIds:project=>redmineCutoverIssueIds(transport,project),
    readIssues:(project,issues,context)=>readRedmineIssues(transport,project,issues,context),
    readIssue:(project,issue,context)=>readRedmineIssue(transport,project,issue,context),
    checkWriteAccess:project=>checkRedmineWriteAccess(transport,project),
    writeBack:(project,issue,patch)=>writeRedmineIssue(transport,project,issue,patch),
    async details(project,issue,kind,cursor,context) {
      if (kind!=='attachment') return redmineDetails(transport,project,issue,kind,cursor,context);
      if (cursor!==null) throw new SourceFailure('invalid-cursor');
      const {files,problems}=await attachmentInventory(transport,project,issue);
      const attachmentBatch:SourceAttachmentBatch=redmineAttachmentBatch(transport,project,issue,files);
      return {items:[...files.values()],next:null,problems,attachmentBatch};
    },
    hiddenDetailIds:(project,issue,kind,ids)=>redmineHiddenDetails(transport,project,issue,kind,ids),
    people:(project,cursor)=>redminePeople(transport,project,cursor),
    beginAttachments:(project,issue)=>beginRedmineAttachments(transport,project,issue),
    attachment:(project,issue,id,maxBytes,onReference)=>readRedmineAttachment(transport,project,issue,id,maxBytes,onReference),
  };
}
