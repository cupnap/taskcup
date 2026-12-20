import {z} from 'zod';
import {SourceFailure,type SourceIssueIdentity,type SourcePatch,type SourceProject,type WritableField} from '../project-source';
import {gid,type AsanaClient} from './asana-http';
import {asanaNotes} from './asana-rich-text';
import {asanaDueDay} from './asana-tasks';
import {read,timestamp} from './source-http';
import {replyFields,shiftedDue,writeRefused,writtenText} from './writeback-text';

export const asanaWritableFields:readonly WritableField[]=['title','description','dueDate'];
const user=z.object({gid});
const membership=z.object({access_level:z.string().max(32).nullish()});
const current=z.object({gid,due_on:z.string().date().nullish(),due_at:timestamp.nullish(),html_notes:z.string().nullish()});
const embedded=/<img\b(?![^>]*\bdata-asana-deleted="true")|\bdata-asana-type="user"/u;
const editing=new Set(['admin','editor']);

// https://developers.asana.com/reference/getmemberships gives the user's access level on the project: commenters and viewers
// cannot edit tasks. A user who reaches the project through a team has no membership of their own and is checked by the first write.
export async function checkAsanaWriteAccess(client:AsanaClient,project:SourceProject) {
  const me=read(user,await client.get('/users/me',{opt_fields:'gid'})).gid;
  const rows=(await client.all('/memberships',{parent:read(gid,project.id),member:me,opt_fields:'access_level'})).map(raw=>read(membership,raw));
  if (rows.length && !rows.some(row=>row.access_level && editing.has(row.access_level))) throw new SourceFailure('write-denied');
}

// https://developers.asana.com/reference/updatetask: a task with a due time keeps it on the new day, a date-only task stays date-only.
// Inline images and user mentions in the current notes cannot be rebuilt from a Taskcup document, so such notes are not replaced.
export async function writeAsanaTask(client:AsanaClient,issue:SourceIssueIdentity,patch:SourcePatch) {
  const id=read(gid,issue.id);
  const task=patch.description || patch.dueDate!==undefined
    ?read(current,await client.get('/tasks/'+id,{opt_fields:'due_on,due_at,html_notes'})):undefined;
  if (patch.description && embedded.test(task?.html_notes??'')) throw writeRefused('description:source-embeds');
  const dates=patch.dueDate===undefined?{}:task?.due_at?{due_at:patch.dueDate===null?null:shiftedDue(task.due_at,asanaDueDay(task)!,patch.dueDate)}
    :{due_on:patch.dueDate};
  const data={...patch.title!==undefined&&{name:patch.title},...patch.description&&{html_notes:asanaNotes(patch.description)},...dates};
  if (!Object.keys(data).length) return;
  const reply=replyFields(await client.write('/tasks/'+id,data,{opt_fields:'name,html_notes'}));
  return {title:writtenText(patch.title,reply.name),description:writtenText(data.html_notes,reply.html_notes)};
}
