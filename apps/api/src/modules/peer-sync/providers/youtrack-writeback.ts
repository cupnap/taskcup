import {z} from 'zod';
import type {SourceDescription,SourceIssueIdentity,SourcePatch,SourceProject,WritableField} from '../project-source';
import {invalid,read} from './source-http';
import {assignRoles,definitionFields,fieldDefinition,privateField} from './youtrack-fields';
import {entityId,type YouTrackClient} from './youtrack-http';
import {visibleIssue} from './youtrack-issues';
import {wholeIssue} from './youtrack-nested';
import {replyFields,sourceMarkdown,writeRefused,writtenText,type FileAddress} from './writeback-text';

export const youtrackWritableFields:readonly WritableField[]=['title','description','dueDate'];
const customFields='id,$type,projectCustomField(isPublic,field('+definitionFields+'))';
const issueFields=z.object({customFields:z.array(z.object({id:entityId,$type:z.string().min(1).max(64),
  projectCustomField:z.object({isPublic:z.boolean().nullish(),field:fieldDefinition}).nullish()}))});

// The due date is a project custom field; a project without one cannot receive it.
async function dueDateField(client:YouTrackClient,project:SourceProject,issue:SourceIssueIdentity) {
  const fields=read(issueFields,await wholeIssue(client,await visibleIssue(client,project,issue,',customFields('+customFields+')'),{customFields})).customFields;
  const roles=assignRoles(fields.flatMap(f=>f.projectCustomField?[f.projectCustomField.field]:[]));
  const due=fields.find(f=>f.projectCustomField && roles.get(f.projectCustomField.field.id)==='dueDate');
  if (!due?.projectCustomField) throw writeRefused('dueDate:missing-field');
  // Taskcup never received a private due date, so its own value must not replace it.
  if (privateField(due.projectCustomField)) throw writeRefused('dueDate:private-field');
  return {id:due.id,name:due.projectCustomField.field.name,$type:due.$type};
}

// https://www.jetbrains.com/help/youtrack/devportal/api-entity-DateIssueCustomField.html: midday UTC of the date, in milliseconds.
function midday(date:string|null) {
  if (date===null) return null;
  const value=Date.parse(date+'T12:00:00.000Z');
  if (!Number.isFinite(value)) throw invalid();
  return value;
}

// YouTrack Markdown embeds an issue file by its name.
const attachedFile:FileAddress=file=>file.reference??undefined;
export const youtrackDescription=(description:SourceDescription)=>sourceMarkdown(description,attachedFile);

// https://www.jetbrains.com/help/youtrack/devportal/operations-api-issues.html updates the summary, the Markdown description
// and custom fields. YouTrack exposes the permissions of an account only through Hub, so Update Issue is confirmed by the first write.
export async function writeYouTrackIssue(client:YouTrackClient,project:SourceProject,issue:SourceIssueIdentity,patch:SourcePatch) {
  const customFields=patch.dueDate===undefined?undefined:[{...await dueDateField(client,project,issue),value:midday(patch.dueDate)}];
  const body={...patch.title!==undefined&&{summary:patch.title},...patch.description&&{description:youtrackDescription(patch.description)},
    ...customFields&&{customFields}};
  if (!Object.keys(body).length) return;
  const id=read(entityId,issue.id);
  const raw=await client.post('issues/'+encodeURIComponent(id),new URLSearchParams({fields:'id,summary,description'}),body),reply=replyFields(raw);
  if (read(z.object({id:entityId}),raw).id!==id) throw invalid();
  return {title:writtenText(body.summary,reply.summary),description:writtenText(body.description,reply.description)};
}
