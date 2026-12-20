import {z} from 'zod';
import {withDefinitions,type SourceDefinitions} from '../project-environment-definitions';
import {parseRecords} from '../project-records';
import {SourceFailure,type SourceIssue,type SourceProject,type SourceRenderContext} from '../project-source';
import {type ClickUpClient,type ClickUpReader,read,taskId} from './clickup-http';
import {clickUpIssueKey} from './clickup-spaces';
import {ownDefinitions} from './clickup-environment';
import {needsFullRecord,readTask,renderTask,type ClickUpTask} from './clickup-tasks';
import {refused,type MeteredReader} from './clickup-budget';

export const pageSize=100;
export const taskPage=z.object({tasks:z.array(z.unknown()).max(pageSize),last_page:z.boolean().optional()})
  .transform(({tasks,last_page:last})=>({tasks,more:last===undefined?tasks.length===pageSize:!last}));
const ancestorShape=z.object({parent:taskId.nullish(),top_level_parent:taskId.nullish()});

const unavailable=(error:unknown)=>error instanceof SourceFailure && error.reason==='unavailable';
const unreadable=(error:unknown)=>error instanceof SourceFailure && error.reason==='invalid-response';

function readTaskSafe(raw:unknown) {
  try {return readTask(raw);} catch {return undefined;}
}

// A list names the checklists of a task without their items.
const withoutChecklists=(raw:unknown)=>({...raw as object,checklists:undefined});

// Reads records one by one, each ancestor once.
function recordReader(client:ClickUpReader,context:SourceRenderContext) {
  const ancestors=new Map<string,z.infer<typeof ancestorShape>|undefined>();
  const get=(id:string,query?:{include_markdown_description:true})=>client.get('/task/'+id,query);
  // A hidden ancestor ends the chain.
  const ancestor=async(id:string)=>{
    if (!ancestors.has(id)) ancestors.set(id,await get(id).then(raw=>read(ancestorShape,raw),(error:unknown)=>{
      if (unavailable(error)) return undefined;
      throw error;
    }));
    return ancestors.get(id);
  };
  // A record without the top of its chain names only its direct parent, so the chain is read task by task. In a loop the
  // top is the first task met twice.
  const withTopParent=async(raw:unknown,task:ClickUpTask)=>{
    if (!task.parent || task.top_level_parent) return raw;
    const seen=new Set([task.id]);
    let top=task.parent;
    while (!seen.has(top)) {
      seen.add(top);
      const above=await ancestor(top);
      if (!above?.parent) break;
      top=above.top_level_parent??above.parent;
    }
    return {...raw as object,top_level_parent:top};
  };
  const full=async(id:string)=>{
    const raw=await get(id,{include_markdown_description:true}),task=readTaskSafe(raw);
    return task?.id===id?{...await withTopParent(raw,task) as object,archived:task.archived}:{id};
  };
  // Undefined: the task was deleted or hidden after it was listed. A record of its id alone is reported as unreadable.
  const complete=async(raw:unknown)=>{
    const listed=readTaskSafe(raw);
    if (!listed || !needsFullRecord(listed)) return raw;
    if (context.listOnly?.()) return withoutChecklists(raw);
    try {
      const record=await full(listed.id);
      return 'archived' in record?{...record,archived:record.archived??listed.archived}:record;
    } catch (error) {
      if (unavailable(error)) return undefined;
      if (unreadable(error)) return {id:listed.id};
      throw error;
    }
  };
  return {complete,full};
}

type Listed={id:string};
// The tasks of a page already taken. Ones that have left the page since are dropped: a cursor never outgrows it.
export function takenIds(page:readonly Listed[],done:readonly string[],taken:readonly Listed[]) {
  const ids=new Set([...done,...taken.map(row=>row.id)]);
  return page.filter(row=>ids.has(row.id)).map(row=>row.id);
}

// Renders rows until the call has spent its requests or its time, or the source refuses one. `consumed` is the number of rows it got through.
export async function renderTasks(client:MeteredReader,rows:(Listed & {raw:unknown})[],project:SourceProject,context:SourceRenderContext) {
  const reader=recordReader(client,context);
  const records:unknown[]=[],gone:SourceIssue[]=[];
  let consumed=0;
  for (const {id,raw} of rows) {
    if (consumed && client.spent()) break;
    let record;
    try {record=await reader.complete(raw);}
    catch (error) {
      if (!consumed || !refused(error)) throw error;
      break;
    }
    if (record===undefined) gone.push({id,key:clickUpIssueKey(id),availability:'unavailable'});
    else records.push(record);
    consumed++;
  }
  let definitions:SourceDefinitions={};
  const {items,problems}=parseRecords(records,raw=>{
    const task=readTask(raw),issue=renderTask(task,project,context);
    if (issue.availability==='available' && context.environment) definitions=withDefinitions(definitions,ownDefinitions(task,context.environment));
    return issue;
  });
  return {items:[...items,...gone],problems,definitions,consumed};
}

export async function readSingleTask(client:ClickUpClient,id:string,project:SourceProject,context:SourceRenderContext) {
  return parseRecords([await recordReader(client,context).full(id)],value=>renderTask(readTask(value),project,context)).items[0];
}
