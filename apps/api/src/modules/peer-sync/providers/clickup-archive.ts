import {z} from 'zod';
import {withDefinitions,type SourceDefinitions} from '../project-environment-definitions';
import {parseRecords} from '../project-records';
import {SourceFailure,type RecordProblem,type SourceIssuePage,type SourceProject,type SourceRenderContext} from '../project-source';
import {type ClickUpReader,count,numericId,read,taskId} from './clickup-http';
import {callRequests,meteredReader,refused} from './clickup-budget';
import {pageSize,renderTasks,takenIds,taskPage} from './clickup-records';
import {clickUpFolderLists,clickUpPlaces} from './clickup-spaces';

// The archive is read place by place after the tasks of the space. `places` are the ones left, null before the first call;
// `done` are the tasks already taken from the current page.
const place=z.union([z.object({folder:numericId,archived:z.boolean()}).strict(),z.object({list:numericId,archived:z.boolean()}).strict()]);
type Place=z.infer<typeof place>;
const cursorShape=z.object({archive:z.object({places:z.array(place).nullable(),page:count,done:z.array(taskId).max(pageSize)}).strict(),
  until:count,project:z.string()}).strict();
export type ArchiveCursor=z.infer<typeof cursorShape>;
const listed=z.object({id:taskId,archived:z.boolean().nullish()});

export const archiveStart=(project:SourceProject,until:number):string=>
  JSON.stringify({archive:{places:null,page:0,done:[]},until,project:project.id} satisfies ArchiveCursor);

export function archiveCursor(page:string,project:SourceProject) {
  try {
    const parsed=cursorShape.safeParse(JSON.parse(page));
    return parsed.success && parsed.data.project===project.id?parsed.data:undefined;
  } catch {return undefined;}
}

// Nothing says whether the search over a space covers the tasks left in an archived list, so they are read here as well.
const wholeLists=(ids:string[]):Place[]=>ids.flatMap(list=>[{list,archived:true},{list,archived:false}]);

async function archivePlaces(client:ClickUpReader,project:SourceProject):Promise<Place[]> {
  const active=await clickUpPlaces(client,project,false),archived=await clickUpPlaces(client,project,true);
  return [...active.folders.map(({id})=>({folder:id,archived:true})),
    ...archived.folders.flatMap(({id})=>[{folder:id,archived:true},{folder:id,archived:false}]),
    ...active.lists.map(({id})=>({list:id,archived:true})),...wholeLists(archived.folderless.map(({id})=>id))];
}

async function archivePage(client:ClickUpReader,{list,archived}:Extract<Place,{list:string}>,page:number) {
  try {
    const {tasks,more}=read(taskPage,await client.get('/list/'+list+'/task',{archived,subtasks:true,include_closed:true,
      include_markdown_description:true,page}));
    // A task without the flag is what the request asked for.
    const {items,problems}=parseRecords(tasks,raw=>{
      const row=read(listed,raw);
      return {id:row.id,archived:row.archived??archived,raw:{...raw as object,archived:row.archived??archived}};
    });
    return {rows:items.filter(row=>row.archived===archived),problems,more};
  } catch (error) {
    // A list deleted since the space was listed has no tasks left.
    if (error instanceof SourceFailure && error.reason==='unavailable') return {rows:[],problems:[],more:false};
    throw error;
  }
}

// https://developer.clickup.com/reference/gettasks returns archived tasks on request; the search over a space leaves them out.
// Most lists have an empty archive, so one call looks through several until it finds a task.
export async function archivedClickUpTasks(source:ClickUpReader,project:SourceProject,cursor:ArchiveCursor,
  context:SourceRenderContext):Promise<SourceIssuePage> {
  const client=meteredReader(source,callRequests);
  let {page,done}=cursor.archive,definitions:SourceDefinitions={};
  let places=cursor.archive.places??await archivePlaces(client,project);
  const items:SourceIssuePage['items']=[],problems:RecordProblem[]=[];
  let advanced=!cursor.archive.places;
  const step=async()=>{
    const [current,...later]=places;
    if ('folder' in current!) {
      places=[...wholeLists((await clickUpFolderLists(client,current.folder,current.archived)).map(({id})=>id)),...later];
      return true;
    }
    const found=await archivePage(client,current!,page),passed=new Set(done);
    const rows=found.rows.filter(row=>!passed.has(row.id));
    const part=await renderTasks(client,rows,project,context);
    items.push(...part.items);
    definitions=withDefinitions(definitions,part.definitions);
    problems.push(...found.problems,...part.problems);
    if (part.consumed<rows.length) {
      done=takenIds(found.rows,done,rows.slice(0,part.consumed));
      return false;
    }
    done=[];
    if (found.more) page++;
    else [places,page]=[later,0];
    return true;
  };
  while (places.length && !items.length && !client.spent()) {
    try {
      if (!await step()) break;
    } catch (error) {
      if (!advanced || !refused(error)) throw error;
      break;
    }
    advanced=true;
  }
  return {items,definitions,...problems.length&&{problems},watermark:String(cursor.until),
    next:places.length?JSON.stringify({...cursor,archive:{places,page,done}}):null};
}
