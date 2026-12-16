import {z} from 'zod';
import type {SourcePerson} from '../project-source';
import {sourceEnum,timestamp} from './source-http';
import {sourcePerson} from './source-people';

const databaseId=z.number().int().positive().safe();
export const issueNumber=z.number().int().positive().max(2147483647);
const login=z.string().min(1).max(100).regex(/^[^\0\p{Cc}]+$/u);

export const userShape=z.object({login,id:databaseId,type:z.string().optional(),name:z.string().nullish(),email:z.string().nullish()});
export function person(user:z.infer<typeof userShape>):SourcePerson {
  return sourcePerson({id:String(user.id),names:[user.name,user.login],email:user.email,active:user.login!=='ghost'});
}

const label=z.union([z.string(),z.object({name:z.string().nullish()})]);
export const milestoneShape=z.object({id:databaseId,number:issueNumber,title:z.string().min(1).max(255),description:z.string().nullish(),
  state:sourceEnum(['open','closed'],'open'),due_on:timestamp.nullish(),closed_at:timestamp.nullish()});
export const issueTypeShape=z.object({id:databaseId,name:z.string().min(1).max(255),is_enabled:z.boolean().optional()});

export const issueShape=z.object({
  id:databaseId,number:issueNumber,title:z.string().max(1024),body:z.string().nullish(),state:sourceEnum(['open','closed'],'open'),
  state_reason:sourceEnum(['completed','reopened','not_planned','duplicate'],'completed').nullish(),user:userShape.nullish(),
  assignees:z.array(userShape).nullish(),labels:z.array(label),milestone:milestoneShape.nullish(),comments:z.number().int().nonnegative(),
  pull_request:z.unknown().optional(),created_at:timestamp,updated_at:timestamp,type:issueTypeShape.nullish(),
  parent_issue_url:z.string().url().nullish(),sub_issues_summary:z.object({total:z.number().int().nonnegative()}).optional(),
});
export type GitHubIssue=z.infer<typeof issueShape>;

export const commentShape=z.object({id:databaseId,body:z.string().nullish(),user:userShape.nullish(),created_at:timestamp,updated_at:timestamp,
  issue_url:z.string().url()});

export const repositoryShape=z.object({id:databaseId,name:z.string().min(1).max(140),full_name:z.string().min(3).max(240),
  has_issues:z.boolean(),disabled:z.boolean().optional()});

export const isPullRequest=(raw:unknown)=>Boolean(raw && typeof raw==='object' && 'pull_request' in raw && raw.pull_request!=null);
