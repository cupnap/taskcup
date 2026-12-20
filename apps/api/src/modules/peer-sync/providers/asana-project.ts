import {z} from 'zod';
import {SourceFailure,type ProjectSource,type SourcePage,type SourceProject} from '../project-source';
import type {PeerSyncStore,StoredCredential,SyncSite} from '../sync-store';
import {AsanaClient,asanaRecords,gid,label} from './asana-http';
import {asanaAttachment,asanaDetails} from './asana-details';
import {asanaEnvironment} from './asana-environment';
import {asanaChanges,asanaPeople,asanaSnapshot} from './asana-scan';
import {readTaskIssue} from './asana-tasks';
import {asanaWritableFields,checkAsanaWriteAccess,writeAsanaTask} from './asana-writeback';
import {read} from './source-http';

// https://developers.asana.com/docs/rate-limits: 150 requests a minute on free plans.
const previewRequests=75;
const listCursor=z.object({workspace:gid,offset:z.string().min(1).max(4096).nullable()}).strict();
const named=z.object({gid,name:z.string()});

// Asana projects have no keys. Initials keep the key readable and the identifier tail keeps it unique.
export function asanaProjectKey(name:string,id:string) {
  const initials=name.normalize('NFKD').split(/[^A-Za-z0-9]+/u).filter(word=>/^[A-Za-z]/u.test(word))
    .map(word=>word[0]!.toUpperCase()).join('').slice(0,6);
  return (initials.length>=2?initials:'AS')+id.slice(-4);
}

function readCursor(page:string|null) {
  if (page===null) return null;
  try {return listCursor.parse(JSON.parse(page));}
  catch {throw new SourceFailure('invalid-cursor');}
}

async function asanaProjects(client:AsanaClient,page:string|null):Promise<SourcePage<SourceProject>> {
  const saved=readCursor(page);
  const workspaces=(await client.all('/workspaces',{opt_fields:'name'})).map(raw=>read(named,raw).gid);
  const index=saved?workspaces.indexOf(saved.workspace):0;
  if (index<0) throw new SourceFailure('invalid-cursor');
  const workspace=workspaces[index];
  if (!workspace) return {items:[],next:null};
  const result=await client.page('/workspaces/'+workspace+'/projects',{opt_fields:'name'},saved?.offset??null);
  const parsed=asanaRecords(result.data,raw=>{
    const project=read(named,raw);
    return {id:project.gid,key:asanaProjectKey(project.name,project.gid),name:label(project.name,project.gid)};
  });
  const following=workspaces[index+1];
  const next=result.next!==null?{workspace,offset:result.next}:following?{workspace:following,offset:null}:null;
  return {items:parsed.items,problems:parsed.problems,next:next&&JSON.stringify(next)};
}

export async function connectAsanaProjectSource(store:PeerSyncStore,site:SyncSite,credential:StoredCredential|undefined,
  signal:AbortSignal):Promise<ProjectSource> {
  if (site.provider!=='asana') throw new SourceFailure('unavailable');
  if (credential?.kind!=='token') throw new SourceFailure('authorization');
  const client=new AsanaClient(store,site,credential.token,signal);
  const rendering=<T extends object>(context:T)=>({...context,baseUrl:site.baseUrl});
  return {
    capabilities:{changes:'cursor',webhooks:false,writeBack:'source',writableFields:asanaWritableFields,issueParticipants:true,
      environment:['statuses','types','fields']},
    limitPreview:()=>client.requests.limit(previewRequests),
    accessUnmarked:async()=>true,
    environment:project=>asanaEnvironment(client,project),
    projects:page=>asanaProjects(client,page),
    issues:(project,cursor,context)=>asanaSnapshot(client,project,cursor,rendering(context)),
    changes:(project,cursor,context)=>asanaChanges(client,project,cursor,rendering(context)),
    readIssue:(project,issue,context)=>readTaskIssue(client,project,issue.id,rendering(context)),
    details:(_project,issue,kind,page,context)=>asanaDetails(client,issue,kind,page,rendering(context)),
    people:(project,page)=>asanaPeople(client,project,page),
    attachment:(_project,issue,id,maxBytes,onReference)=>asanaAttachment(client,issue,id,maxBytes,onReference),
    checkWriteAccess:project=>checkAsanaWriteAccess(client,project),
    writeBack:(_project,issue,patch)=>writeAsanaTask(client,issue,patch),
  };
}
