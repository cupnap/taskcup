import {z} from 'zod';
import {SourceFailure,type ProjectSource,type SourceProject} from '../project-source';
import type {PeerSyncStore,StoredCredential,SyncSite} from '../sync-store';
import {mondayBoard,mondayEnvironment,type MondayBoard} from './monday-board';
import {mondayAttachments,mondayComments,mondayDownload} from './monday-details';
import {MondayClient} from './monday-http';
import {mondayIssues,readMondayItem} from './monday-issues';
import {mondayBoardKey} from './monday-keys';
import {mondaySubscribers} from './monday-people';
import {mondayId} from './monday-shapes';
import {checkMondayWriteAccess,mondayWritableFields,writeMondayItem} from './monday-writeback';

const boardsPerPage=50;
const boardPage=z.object({boards:z.array(z.object({id:mondayId,name:z.string().max(1000),type:z.string().max(64).nullish()}).nullable()).max(boardsPerPage)});

function boardName(name:string,id:string) {
  const text=Array.from(name.replace(/[\0\p{Cc}\p{Cs}]/gu,' ').trim()).slice(0,120).join('').trim();
  return text||'Board '+id;
}

export async function connectMondayProjectSource(store:PeerSyncStore,site:SyncSite,credential:StoredCredential|undefined,
  signal:AbortSignal):Promise<ProjectSource> {
  const client=MondayClient.connect(store,site,credential,signal);
  const boards=new Map<string,Promise<MondayBoard>>();
  const board=(project:SourceProject)=>{
    let loaded=boards.get(project.id);
    if (!loaded) {
      loaded=mondayBoard(client,project);
      loaded.catch(()=>boards.delete(project.id));
      boards.set(project.id,loaded);
    }
    return loaded;
  };
  return {
    capabilities:{changes:'rescan',webhooks:false,writeBack:'source',writableFields:mondayWritableFields,issueParticipants:true,
      environment:['statuses','types','fields']},
    accessUnmarked:async()=>true,
    environment:async project=>mondayEnvironment(await board(project)),
    async projects(cursor) {
      if (cursor!==null && !/^[1-9]\d{0,6}$/u.test(cursor)) throw new SourceFailure('invalid-cursor');
      const page=cursor===null?1:Number(cursor);
      const data=await client.query(boardPage,`query TaskcupBoards($page: Int!, $limit: Int!) {
        boards(page: $page, limit: $limit, state: active, order_by: created_at) { id name type }
      }`,{page,limit:boardsPerPage});
      const items=data.boards.flatMap(row=>row && (!row.type || row.type==='board')?[{id:row.id,key:mondayBoardKey(row.name,row.id),name:boardName(row.name,row.id)}]:[]);
      return {items,next:data.boards.length===boardsPerPage?String(page+1):null};
    },
    issues:async(project,cursor,context)=>mondayIssues(client,await board(project),cursor,context),
    changes:async(project,cursor,context)=>mondayIssues(client,await board(project),cursor,context),
    readIssue:async(project,issue,context)=>readMondayItem(client,await board(project),issue,context),
    checkWriteAccess:project=>checkMondayWriteAccess(client,project),
    writeBack:async(project,issue,patch)=>writeMondayItem(client,await board(project),issue,patch),
    async details(project,issue,kind,cursor) {
      if (kind==='worklog') return {items:[],next:null};
      const current=await board(project);
      return kind==='comment'?mondayComments(client,current,issue,cursor):mondayAttachments(client,current,issue);
    },
    people:(project)=>mondaySubscribers(client,project),
    attachment:async(project,issue,id,maxBytes)=>mondayDownload(client,await board(project),issue,id,maxBytes),
  };
}
