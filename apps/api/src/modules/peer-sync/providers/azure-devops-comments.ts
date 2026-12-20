import {z} from 'zod';
import type {SourceIssueIdentity,SourceProject} from '../project-source';
import {azureVersions,type AzureDevOpsClient} from './azure-devops-http';
import {identityRef} from './azure-devops-records';
import {count,invalid,read,timestamp} from './source-http';

const pageSize=200;
export const numericId=z.string().regex(/^[1-9]\d{0,9}$/u);
// The reference defines "id" while its samples show "commentId": accept either when they agree.
const commentId=z.object({id:count.optional(),commentId:count.optional()})
  .refine(({id,commentId:legacy})=>(id??legacy)!==undefined && (id===undefined || legacy===undefined || id===legacy))
  .transform(({id,commentId:legacy})=>String(id??legacy));
const comment=z.object({text:z.string().optional(),renderedText:z.string().optional(),createdBy:identityRef.optional(),
  createdOnBehalfOf:identityRef.optional(),createdDate:timestamp,createdOnBehalfDate:timestamp.optional(),modifiedDate:timestamp.optional(),
  isDeleted:z.boolean().optional()});
const commentList=z.object({totalCount:count.optional(),comments:z.array(z.unknown()).max(pageSize),
  continuationToken:z.string().min(1).max(4096).nullish()});

export const deletedComment=(raw:unknown)=>comment.safeParse(raw).data?.isDeleted===true;
// The text of a Markdown comment is Markdown; only renderedText shows its pictures as HTML.
export const renderedComment={'$expand':'renderedText'};

export async function commentPage(client:AzureDevOpsClient,project:SourceProject,issue:SourceIssueIdentity,cursor:string|null) {
  const params:Record<string,string>={'$top':String(pageSize),order:'asc',...renderedComment};
  if (cursor!==null) params.continuationToken=cursor;
  const path='wit/workItems/'+read(numericId,issue.id)+'/comments';
  const data=read(commentList,await client.json(client.url(project.id,path,params,azureVersions.comments),{hasCursor:cursor!==null}));
  const next=data.continuationToken??null;
  if (next!==null && (next===cursor || !data.comments.length)) throw invalid();
  return {rows:data.comments.filter(raw=>!deletedComment(raw)),next};
}

export function readComment(raw:unknown) {
  const row=read(comment,raw),created=row.createdOnBehalfDate??row.createdDate;
  return {id:read(commentId,raw),created,updated:row.modifiedDate??created,author:row.createdOnBehalfOf??row.createdBy??null,html:row.renderedText??row.text};
}
