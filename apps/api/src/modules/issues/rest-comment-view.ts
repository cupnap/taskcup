import {taskcupNumber,dateTimeCheck,documentToAdf,idSchema,richDocumentSchema,type CommentVisibility,type IssueComment} from '@taskcup/shared';
import {z} from 'zod';
import {parseRestVisibility,restVisibilityResponse,type restVisibilityInput} from '../../core/activity-audience';
import {ApiError} from '../../core/errors';
import {restExternalIds,restId} from '../../core/rest-ids';
import type {IssueConnection} from './reader';

const user = z.object({accountId:idSchema,displayName:z.string()});
export const restCommentSchema = z.object({
  id:restId,self:z.string(),author:user,updateAuthor:user,body:richDocumentSchema,
  created:z.string().check(dateTimeCheck),updated:z.string().check(dateTimeCheck),version:taskcupNumber().int().positive(),visibility:restVisibilityResponse.optional(),
  jsdPublic:z.literal(false).optional(),
});
export const restCommentPageSchema = z.object({
  comments:restCommentSchema.array(),startAt:taskcupNumber().int().nonnegative(),
  maxResults:taskcupNumber().int().positive(),total:taskcupNumber().int().nonnegative(),
});

const internalProperty = 'sd.public.comment';
type RestCommentProperties = {key:string; value:unknown}[] | undefined;

// Jira marks internal comments through the sd.public.comment property and reports them as jsdPublic:false.
export async function restCommentVisibility(client:Parameters<typeof parseRestVisibility>[0],
  visibility:z.infer<typeof restVisibilityInput> | null | undefined, properties:RestCommentProperties): Promise<CommentVisibility | undefined> {
  const internal = properties?.find(({key}) => key === internalProperty)?.value;
  const marked = internal && typeof internal === 'object' && 'internal' in internal ? (internal as {internal:unknown}).internal : undefined;
  if (marked === true && visibility) throw new ApiError(400,'INVALID_INPUT','An internal comment cannot also name a role or group');
  if (marked === true) return {type:'internal'};
  if (visibility === null || (visibility === undefined && marked === false)) return {type:'public'};
  const parsed = await parseRestVisibility(client,visibility);
  return parsed ? {type:parsed.kind,id:parsed.id} : undefined;
}

function presentVisibility(visibility:CommentVisibility) {
  if (visibility.type === 'role' || visibility.type === 'group') return {visibility:{type:visibility.type,identifier:visibility.id}};
  return visibility.type === 'internal' ? {jsdPublic:false as const} : {};
}

function present(item:IssueComment,id:string,issueId:string) {
  const user = ({id,name}:IssueComment['author']) => ({accountId:id,displayName:name});
  return {
    id,self:'/rest/api/3/issue/'+issueId+'/comment/'+id,author:user(item.author),
    updateAuthor:user(item.editor ?? item.author),body:documentToAdf(item.bodyDocument),created:item.createdAt,
    updated:item.editedAt ?? item.createdAt,version:item.version,...presentVisibility(item.visibility),
  };
}

export async function presentRestComments(client:IssueConnection,entries:IssueComment[]) {
  const comments = await restExternalIds(client,'issue_comments',entries.map(({id})=>id));
  const issues = await restExternalIds(client,'issues',entries.map(({issueId})=>issueId));
  return entries.flatMap(item=>{
    const id = comments.get(item.id);
    const issueId = issues.get(item.issueId);
    return id && issueId ? [present(item,id,issueId)] : [];
  });
}
