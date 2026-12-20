import {z} from 'zod';
import {SourceFailure,type SourceIssueIdentity,type SourcePatch,type SourceProject,type WritableField} from '../project-source';
import type {GitHubClient} from './github-http';
import {issueId} from './github-issues';
import type {SourceDescription} from '../project-source';
import {read} from './source-http';
import {replyFields,sourceMarkdown,writtenText} from './writeback-text';

// GitHub issues have no due date. Milestone dates belong to the milestone, not to the issue.
export const githubWritableFields:readonly WritableField[]=['title','description'];
const repositoryAccess=z.object({private:z.boolean(),permissions:z.object({push:z.boolean()}).partial().optional()});

// https://docs.github.com/en/rest/repos/repos#get-a-repository reports the account's role; a classic token also lists
// its scopes. A fine-grained token reports no scopes, so its Issues permission is confirmed by the first write.
export async function checkGitHubWriteAccess(client:GitHubClient,project:SourceProject) {
  const reply=await client.inspect((await client.repository(project)).path);
  const repo=read(repositoryAccess,reply.body);
  if (repo.permissions?.push===false) throw new SourceFailure('write-denied');
  if (reply.scopes && !reply.scopes.includes('repo') && !(reply.scopes.includes('public_repo') && !repo.private))
    throw new SourceFailure('write-denied');
}

// https://docs.github.com/en/rest/issues/issues#update-an-issue stores the body as GitHub Flavored Markdown.
export const githubBody=(description:SourceDescription)=>sourceMarkdown(description);

export async function writeGitHubIssue(client:GitHubClient,project:SourceProject,issue:SourceIssueIdentity,patch:SourcePatch) {
  const body={...patch.title!==undefined&&{title:patch.title},...patch.description&&{body:githubBody(patch.description)}};
  if (!Object.keys(body).length) return;
  const reply=replyFields((await client.write('PATCH',(await client.repository(project)).path+'/issues/'+issueId(issue.id),body)).body);
  return {title:writtenText(body.title,reply.title),description:writtenText(body.body,reply.body)};
}
