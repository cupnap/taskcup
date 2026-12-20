import {z} from 'zod';
import {isUnread,readable} from './github-connections';

// https://docs.github.com/public/fpt/schema.docs.graphql: IssueFieldVisibility. A field is restricted until somebody opens it, and
// only ALL shows it to everyone who sees the issue. A visibility that is missing or new keeps the field closed, and one that GitHub
// failed to tell is not known: what was transferred before stays.
export const visibilitySelection='... on IssueFieldCommon{visibility}';
export type Access='open'|'closed'|'unknown';
export const issueFieldShape=readable(z.object({visibility:readable(z.string())}));
export function issueFieldAccess(field:z.output<typeof issueFieldShape>):Access {
  if (isUnread(field) || isUnread(field?.visibility)) return 'unknown';
  return field?.visibility==='ALL'?'open':'closed';
}

// The issues of a public or internal repository have more readers than a private project attached to it. Who reads the project
// of a private repository is confirmed when the transfer starts, like the rest of what the token sees.
export const projectShape={public:readable(z.boolean())};
export const repositoryVisibility=readable(z.string());
export function projectAccess(project:{public?:unknown},repository:unknown):Access {
  if (project.public===true || repository==='PRIVATE') return 'open';
  return isUnread(project.public) || isUnread(repository)?'unknown':'closed';
}
