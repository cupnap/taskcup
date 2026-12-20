import {z} from 'zod';
import type {SourceDescription,SourceIssueIdentity,SourcePatch,WritableField} from '../project-source';
import {invalid,linearId,read,type LinearClient} from './linear-http';
import {replyFields,sourceMarkdown,writtenText} from './writeback-text';

export const linearWritableFields:readonly WritableField[]=['title','description','dueDate'];
const updateMutation=`mutation LinearIssueUpdate($id: String!, $input: IssueUpdateInput!) {
  issueUpdate(id: $id, input: $input) { success issue { id title description } }
}`;
const payload=z.object({issueUpdate:z.object({success:z.boolean(),issue:z.object({id:linearId,title:z.unknown(),description:z.unknown()}).nullish()})});

export const linearDescription=(description:SourceDescription)=>sourceMarkdown(description);

// https://linear.app/developers/graphql: issueUpdate stores the description as Markdown and the due date as a TimelessDate.
// Linear exposes no query for the permissions of an API key, so a key restricted to reading is refused by the first write.
export async function writeLinearIssue(client:LinearClient,issue:SourceIssueIdentity,patch:SourcePatch) {
  const input={...patch.title!==undefined&&{title:patch.title},...patch.description&&{description:linearDescription(patch.description)},
    ...patch.dueDate!==undefined&&{dueDate:patch.dueDate}};
  if (!Object.keys(input).length) return;
  const result=await client.mutate(updateMutation,{id:read(linearId,issue.id),input},payload);
  if (!result.issueUpdate.success || result.issueUpdate.issue?.id!==issue.id) throw invalid();
  const reply=replyFields(result.issueUpdate.issue);
  return {title:writtenText(input.title,reply.title),description:writtenText(input.description,reply.description)};
}
