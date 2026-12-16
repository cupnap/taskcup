import {z} from 'zod';
import type {SourcePerson} from '../project-source';
import {count,sourceEnum,timestamp} from './source-http';
import {gitlabId} from './gitlab-project-http';
import {sourcePerson,withoutAddress} from './source-people';

const text=z.string().max(1_100_000);
const name=z.string().max(255).regex(/^[^\0\p{Cc}]*$/u);
const date=z.string().date();

// https://docs.gitlab.com/api/users/ UserBasic. Email appears only where the instance exposes it.
export const userShape=z.object({id:gitlabId,username:name.min(1),name:name.nullish(),state:z.string().max(64).optional(),email:z.string().optional()})
  .transform(({id,username,name,state,email}):SourcePerson=>{
    const shown=withoutAddress(name);
    const label=shown && shown!==username?shown+' (@'+username+')':'@'+username;
    return sourcePerson({id:String(id),names:[label],email,active:state===undefined || state==='active'});
  });

export const projectShape=z.object({id:gitlabId,name:name.min(1),path:name.min(1),path_with_namespace:z.string().min(1).max(2048),
  name_with_namespace:name.nullish(),web_url:z.string().url().max(2048)});

// https://docs.gitlab.com/api/milestones/
export const milestoneShape=z.object({id:gitlabId,title:name.min(1),description:text.nullish(),state:z.string().max(32),
  start_date:date.nullish(),due_date:date.nullish()});

// https://docs.gitlab.com/api/iterations/ returns numeric states: 1 upcoming, 2 current, 3 closed.
export const iterationShape=z.object({id:gitlabId,title:name.nullish(),description:text.nullish(),state:z.union([z.number().int(),z.string().max(32)]),
  start_date:date.nullish(),due_date:date.nullish()});

// https://docs.gitlab.com/api/issues/#move-an-issue sets moved_to_id on the closed original.
export const issueScope=z.object({id:gitlabId,iid:gitlabId,project_id:gitlabId,confidential:z.boolean(),moved_to_id:gitlabId.nullish()});

// https://docs.gitlab.com/api/issues/ IssueBasic and Issue entities. Premium keys stay absent on other tiers.
export const issueShape=issueScope.extend({
  title:z.string().min(1).max(255),description:text.nullable(),state:z.string().max(32),created_at:timestamp,updated_at:timestamp,
  labels:z.array(z.string().max(255)),milestone:milestoneShape.nullish(),author:userShape.nullish(),assignee:userShape.nullish(),
  assignees:z.array(userShape).optional(),closed_by:userShape.nullish(),issue_type:z.string().max(64).optional(),type:z.string().max(64).optional(),
  user_notes_count:count,due_date:date.nullish(),time_stats:z.object({total_time_spent:z.number().int().safe()}),
  severity:z.string().max(32).optional(),weight:z.number().int().safe().nullish(),iteration:iterationShape.nullish(),web_url:z.string().max(2048),
});
export type GitLabIssue=z.output<typeof issueShape>;

// https://docs.gitlab.com/api/issue_links/
export const linkShape=z.object({id:gitlabId,iid:gitlabId,project_id:gitlabId,web_url:z.string().max(2048),
  link_type:sourceEnum(['relates_to','blocks','is_blocked_by'],'relates_to')});

// https://docs.gitlab.com/api/notes/ — internal replaced the confidential flag.
export const noteShape=z.object({id:gitlabId,body:text,author:userShape.nullish(),created_at:timestamp,updated_at:timestamp,
  system:z.boolean(),internal:z.boolean().optional(),confidential:z.boolean().nullish()});
export type GitLabNote=z.output<typeof noteShape>;
export const privateNote=(note:Pick<GitLabNote,'internal'|'confidential'>)=>note.internal===true || note.confidential===true;

const globalId=(model:string)=>z.string().max(128).regex(/^gid:\/\/gitlab\/[A-Za-z]+\/[1-9]\d{0,18}$/u)
  .refine(id=>id.startsWith('gid://gitlab/'+model+'/')).transform(id=>id.slice(id.lastIndexOf('/')+1));
export const timelogId=globalId('Timelog');
export const workItemId=globalId('WorkItem');

// GraphQL users carry global IDs; the REST numeric ID keeps one identity for people mapping.
export const graphUserShape=z.object({id:globalId('User'),username:name.min(1),name:name.nullish(),state:z.string().max(64).nullish()})
  .transform(({id,username,name,state}):z.input<typeof userShape>=>({id:Number(id),username,name,...state&&{state:state.toLowerCase()}})).pipe(userShape);
