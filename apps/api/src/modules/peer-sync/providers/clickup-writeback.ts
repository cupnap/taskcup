import {SourceFailure,type SourceIssueIdentity,type SourcePatch,type SourceProject,type WritableField} from '../project-source';
import {isoTime,read,taskId,type ClickUpClient} from './clickup-http';
import {clickUpScope} from './clickup-spaces';
import {clickUpChecklists,clickUpDueDay,readTask} from './clickup-tasks';
import {checklistBlocks} from './clickup-text';
import {dueTime,framedMarkdown,replyFields,shiftedDue,writtenText} from './writeback-text';

// ClickUp v2 exposes no token or role check before a write, so the first refused write reports the missing permission.
export const clickUpWritableFields:readonly WritableField[]=['title','description','dueDate'];

function description(markdown:string) {
  return markdown.trim()?{markdown_content:markdown}:{description:' '};
}

// https://developer.clickup.com/reference/updatetask takes Markdown in markdown_content and clears the description with a
// single space. Checklists shown after the description are separate ClickUp records and are never written into it.
export async function writeClickUpTask(client:ClickUpClient,project:SourceProject,issue:SourceIssueIdentity,patch:SourcePatch) {
  const id=read(taskId,issue.id);
  const task=patch.description || patch.dueDate!==undefined?readTask(await client.get('/task/'+id,{include_markdown_description:true})):undefined;
  if (task && (task.id!==id || task.space.id!==clickUpScope(project).space)) throw new SourceFailure('unavailable');
  const previous=task?.due_date??null;
  const due=patch.dueDate===undefined?{}:patch.dueDate===null?{due_date:null}
    :previous!==null?{due_date:Date.parse(shiftedDue(isoTime(previous),clickUpDueDay(previous,task?.due_date_time===false),patch.dueDate))}
    :{due_date:Date.parse(dueTime(null,patch.dueDate)),due_date_time:false};
  const markdown=patch.description && task && framedMarkdown(patch.description,[],checklistBlocks(clickUpChecklists(task)));
  const body={...patch.title!==undefined&&{name:patch.title},...markdown!==undefined&&description(markdown),...due};
  if (!Object.keys(body).length) return;
  const reply=replyFields(await client.write('/task/'+id,body));
  return {title:writtenText(patch.title,reply.name),description:writtenText(markdown,reply.markdown_description??undefined)};
}
