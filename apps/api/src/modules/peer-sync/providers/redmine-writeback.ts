import {looksLikeWiki} from '@taskcup/shared';
import {z} from 'zod';
import {SourceFailure,type SourceIssueIdentity,type SourcePatch,type SourceProject,type WritableField} from '../project-source';
import {read,redmineDate,redmineId,type RedmineTransport} from './redmine-http';
import {issueId,issuePath,requireVisibleIssue} from './redmine-records';
import {documentToTextile} from './redmine-textile';
import {sourceDocument,sourceMarkdown,writeRefused,type FileAddress} from './writeback-text';

export const redmineWritableFields:readonly WritableField[]=['title','description','dueDate'];
// https://www.redmine.org/projects/redmine/wiki/Rest_Users: memberships list the roles of each project.
const currentUser=z.object({user:z.object({admin:z.boolean().optional(),
  memberships:z.array(z.object({project:z.object({id:redmineId}).optional(),roles:z.array(z.object({id:redmineId}))})).optional()})});
const roleShape=z.object({role:z.object({permissions:z.array(z.string()).optional()})});
const stored=z.object({subject:z.string(),description:z.string().nullable().optional(),due_date:redmineDate.nullable(),
  journals:z.array(z.object({notes:z.string().nullable().optional()})).max(10000).optional()});
const recent=z.object({issues:z.array(z.object({description:z.string().nullable().optional()})).max(100)});
type Description=NonNullable<SourcePatch['description']>;
export type RedmineFormat='textile'|'markdown';
type Format=RedmineFormat;
const unknownFormat='description:unknown-format';
// Redmine embeds an attached file by its name in both formats.
const attachedFile:FileAddress=file=>file.name;
// Signals the two formats do not share: Textile links, block signatures and @code@, against Markdown links, fences and headings.
const textileSignals=[/"[^"\n]+":(?:https?:\/\/|\/)\S/u,/^[ \t]*(?:h[1-6]|bq|bc|pre|p)\.[ \t]+\S/mu,/(?:^|\s)@[^@\s][^@\n]*@(?=\s|$)/u,/<pre>/u,/^[ \t]*-{4,}[ \t]*$/mu];
const markdownSignals=[/\[[^\]\n]*\]\([^)\s]+\)/u,/^[ \t]{0,3}(?:```|~~~)/mu,/^[ \t]{0,3}#{1,6}[ \t]+\S/mu,/\*\*[^*\n]+\*\*/u,/^[ \t]{0,3}>[ \t]/mu];

// https://www.redmine.org/projects/redmine/wiki/Rest_Roles serves the permissions of a role since Redmine 2.2.
// A key without a membership may still edit a public project through the non-member role, which the API does not expose.
export async function checkRedmineWriteAccess(transport:RedmineTransport,project:SourceProject) {
  const {user}=read(currentUser,await transport.json('/users/current.json?include=memberships'));
  if (user.admin) return;
  const membership=user.memberships?.find(entry=>entry.project?.id===project.id);
  if (!membership) return;
  for (const {id} of membership.roles) {
    const raw=await transport.optional('/roles/'+id+'.json');
    if (raw===undefined) return;
    const permissions=read(roleShape,raw).role.permissions;
    if (!permissions || permissions.includes('edit_issues') || permissions.includes('edit_own_issues')) return;
  }
  throw new SourceFailure('write-denied');
}

function formatOf(text:string|null|undefined):Format|undefined {
  if (!text?.trim()) return;
  const count=(signals:RegExp[])=>signals.filter(signal=>signal.test(text)).length;
  const textile=count(textileSignals)+(looksLikeWiki(text)?1:0),markdown=count(markdownSignals);
  return textile>markdown?'textile':markdown>textile?'markdown':undefined;
}

// The text formatting is a site setting the REST API does not expose, so it is read from texts the site already formatted:
// the description, then the notes of the issue, then recent issues of the project.
async function siteFormat(transport:RedmineTransport,project:SourceProject,before:z.output<typeof stored>) {
  for (const text of [before.description,...(before.journals??[]).map(journal=>journal.notes).reverse()]) {
    const format=formatOf(text);
    if (format) return format;
  }
  const {issues}=read(recent,await transport.json('/issues.json?project_id='+encodeURIComponent(project.id)+'&status_id=*&sort=updated_on:desc&limit=25'));
  for (const {description} of issues) {
    const format=formatOf(description);
    if (format) return format;
  }
}

// Text without formatting reads the same in both formats, so it needs no format; formatted text is written in `format`.
export function redmineDescription(description:Description,format:Format|undefined) {
  const source=sourceDocument(description,attachedFile);
  const textile=documentToTextile(source.document,id=>source.context.media?.(id)?.url),markdown=sourceMarkdown(description,attachedFile);
  if (textile===markdown) return markdown;
  if (!format) throw writeRefused(unknownFormat);
  return format==='textile'?textile:markdown;
}

async function markup(transport:RedmineTransport,project:SourceProject,before:z.output<typeof stored>,description:Description) {
  try {
    return redmineDescription(description,undefined);
  } catch (error) {
    if (!(error instanceof SourceFailure) || error.detail!==unknownFormat) throw error;
    return redmineDescription(description,await siteFormat(transport,project,before));
  }
}

const same=(left:string|null|undefined,right:string|null|undefined)=>(left??'').replace(/\r\n?/gu,'\n').trim()===(right??'').replace(/\r\n?/gu,'\n').trim();

// https://www.redmine.org/projects/redmine/wiki/Rest_Issues#Updating-an-issue. Redmine drops attributes the workflow keeps
// read-only for the role and still answers 204, so the stored values are compared after the write.
export async function writeRedmineIssue(transport:RedmineTransport,project:SourceProject,issue:SourceIssueIdentity,patch:SourcePatch) {
  if (patch.title===undefined && patch.description===undefined && patch.dueDate===undefined) return;
  const before=read(stored,await requireVisibleIssue(transport,project,issue,patch.description?'journals':''));
  const body={...patch.title!==undefined&&{subject:patch.title},
    ...patch.description&&{description:await markup(transport,project,before,patch.description)},
    ...patch.dueDate!==undefined&&{due_date:patch.dueDate}};
  await transport.write(issuePath(issueId(issue)),{issue:body});
  const after=read(stored,await requireVisibleIssue(transport,project,issue));
  if (body.subject!==undefined && !same(after.subject,body.subject) || body.description!==undefined && !same(after.description,body.description)
    || body.due_date!==undefined && after.due_date!==body.due_date) throw new SourceFailure('write-denied');
}
