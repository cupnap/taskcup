import {z} from 'zod';
import {SourceFailure,type SourceDescription,type SourceIssueIdentity,type SourcePatch,type SourceProject,type WritableField} from '../project-source';
import {invalid,read} from './source-http';
import type {GitLabClient} from './gitlab-project-http';
import {gitlabIid,projectPath} from './gitlab-project-scope';
import {issuesPath} from './gitlab-project-issues';
import {replyFields,sourceMarkdown,writtenText,type FileAddress} from './writeback-text';

export const gitlabWritableFields:readonly WritableField[]=['title','description','dueDate'];
// https://docs.gitlab.com/user/permissions/: editing issues of other authors starts at Planner (15); Guest edits only its own.
const plannerAccess=15;
const access=z.object({access_level:z.number().int()}).nullish();
const projectAccess=z.object({archived:z.boolean().optional(),permissions:z.object({project_access:access,group_access:access}).nullish()});
const tokenScopes=z.object({scopes:z.array(z.string()),granular_scopes:z.array(z.unknown()).nullish()});

// https://docs.gitlab.com/api/projects/ reports the account's role. https://docs.gitlab.com/api/personal_access_tokens/
// lists the scopes of personal, project and group tokens; OAuth tokens are not listed there and are confirmed by the first write.
export async function checkGitLabWriteAccess(client:GitLabClient,project:SourceProject) {
  const target=read(projectAccess,await client.get(projectPath(project.id)));
  if (target.archived) throw new SourceFailure('write-denied');
  const levels=[target.permissions?.project_access,target.permissions?.group_access].flatMap(level=>level?[level.access_level]:[]);
  if (levels.length && Math.max(...levels)<plannerAccess) throw new SourceFailure('write-denied');
  const token=tokenScopes.safeParse(await client.optional('/personal_access_tokens/self'));
  if (token.success && !token.data.granular_scopes?.length && !token.data.scopes.includes('api')) throw new SourceFailure('write-denied');
}

// https://docs.gitlab.com/api/project_markdown_uploads/: a project upload is embedded by its secret, relative to the project.
const upload:FileAddress=file=>file.reference?'/uploads/'+file.reference+'/'+encodeURIComponent(file.name):undefined;
export const gitlabDescription=(description:SourceDescription)=>sourceMarkdown(description,upload);

// https://docs.gitlab.com/api/issues/#edit-an-issue keeps the description as GitLab Flavored Markdown and the due date as YYYY-MM-DD.
export async function writeGitLabIssue(client:GitLabClient,project:SourceProject,issue:SourceIssueIdentity,patch:SourcePatch) {
  const body={...patch.title!==undefined&&{title:patch.title},...patch.description&&{description:gitlabDescription(patch.description)},
    ...patch.dueDate!==undefined&&{due_date:patch.dueDate}};
  if (!Object.keys(body).length) return;
  const reply=await client.write(issuesPath(project)+'/'+String(gitlabIid(project,issue.key)),body),shown=replyFields(reply);
  const written=read(z.object({id:z.number().int().positive().safe()}),reply);
  if (String(written.id)!==issue.id) throw invalid();
  return {title:writtenText(body.title,shown.title),description:writtenText(body.description,shown.description)};
}
