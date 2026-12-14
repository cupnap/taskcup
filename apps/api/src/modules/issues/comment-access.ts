import type {Actor, CommentEventAccess, CommentVisibility} from '@taskcup/shared';
import {ApiError} from '../../core';
import {commentAudienceCte,commentAudienceSql,commentEventAudienceSql,commentEventSnapshotSql,commentIssueAudience,missingCommentGroup} from '../../core/comment-audience';
import type {IssueConnection} from './reader';

export type CommentAudience = {
  visibilityKind: CommentVisibility['type'];
  visibilityTarget: string | null;
  visibilityProjectId: string | null;
  audienceGroupMissing?: boolean;
};

export const commentAudienceColumns = (alias: string) => `${alias}.visibility_kind AS "visibilityKind",
  ${alias}.visibility_target AS "visibilityTarget",${alias}.visibility_project_id AS "visibilityProjectId",
  ${missingCommentGroup(`${alias}.visibility_kind`,`${alias}.visibility_target`)} AS "audienceGroupMissing"`;

export const commentHistoryField = (field:string) =>
  `(${field} LIKE 'commentBody.%' OR ${field} LIKE 'commentVisibility.%' OR ${field} LIKE 'commentPin.%')`;

export function readableCommentChangeSql(history:string,keys:string,readableComments?:string) {
  const field = `${history}.field`;
  const id = `substr(${field},strpos(${field},'.')+1)`;
  // Keep a hashed membership test even when PostgreSQL estimates one
  // distinct comment on this issue and would choose a nested-loop semi-join.
  const current = readableComments
    ? `((${history}.issue_id,${id}) IN (SELECT issue_id,comment_id FROM ${readableComments})) IS TRUE`
    : `EXISTS (SELECT FROM issue_comments c WHERE c.issue_id=${history}.issue_id AND ${commentAudienceSql('c',keys)}
        AND c.id=CASE WHEN pg_input_is_valid(${id},'uuid') THEN ${id}::uuid END AND c.id::text=${id})`;
  return `(${commentAudienceSql(history,keys)} AND ${commentAudienceSql(history,keys,'next_')} AND ${current})`;
}

export const commentHistoryAudienceSql = (history:string,keys:string,readableComments?:string) =>
  `CASE WHEN ${commentHistoryField(history + '.field')} THEN ${readableCommentChangeSql(history,keys,readableComments)} ELSE true END`;

export const missingComment = () => new ApiError(404,'NOT_FOUND','Comment not found');

export function presentCommentVisibility(audience: CommentAudience): CommentVisibility {
  const {visibilityKind:type,visibilityTarget:id} = audience;
  if (audience.audienceGroupMissing) return {type:'role',id:'admin'};
  if (type === 'role' || type === 'group') return {type,id:id!};
  return {type};
}

export async function commentVisibilityOptions(client: IssueConnection, actor: Actor, projectId: string) {
  const choices: {visibility: CommentVisibility; name?: string}[] = [{visibility:{type:'public'}}];
  if (actor.anonymous) return choices;
  const {rows} = await client.query<{type:'internal'|'role'|'group'; id:string; name:string}>(`
    WITH ${commentAudienceCte('$1','SELECT $2::uuid AS project_id')}
    SELECT 'internal' AS type,NULL AS id,NULL AS name FROM comment_audience
      WHERE 'internal:'=ANY(keys)
    UNION ALL SELECT 'role',r.id,r.name FROM permission_roles r CROSS JOIN comment_audience WHERE 'role:' || r.id=ANY(keys)
    UNION ALL SELECT 'group',g.id::text,g.name FROM permission_groups g CROSS JOIN comment_audience WHERE 'group:' || g.id=ANY(keys)
    ORDER BY type DESC,name,id`, [actor.id,projectId]);
  for (const {type,id,name} of rows)
    choices.push(type === 'internal' ? {visibility:{type}} : {visibility:{type,id},name});
  return choices;
}

export async function resolveCommentAudience(
  client: IssueConnection, actor: Actor, projectId: string, visibility: CommentVisibility = {type:'public'},
): Promise<CommentAudience> {
  const {type} = visibility;
  if (type === 'public') return {visibilityKind:type,visibilityTarget:null,visibilityProjectId:null};
  const target = 'id' in visibility ? visibility.id.toLowerCase() : null;
  const {rows:[row]} = await client.query<{allowed:boolean}>(
    `WITH ${commentAudienceCte('$4','SELECT $3::uuid AS project_id')}
      SELECT ($1 || ':' || coalesce($2,''))=ANY(keys) AS allowed FROM comment_audience`,[type,target,projectId,actor.anonymous ? null : actor.id]);
  if (!row?.allowed) throw new ApiError(404,'NOT_FOUND','Comment audience not found');
  return {visibilityKind:type,visibilityTarget:target,visibilityProjectId:projectId};
}

export async function snapshotCommentActivity(client:IssueConnection,issueId:string,commentId:string,
  kind:'created'|'edited'|'deleted',audience:CommentAudience,next?:CommentAudience,
) {
  const first = audience.visibilityKind === 'public' && next ? next : audience;
  const second = first === audience ? next : undefined;
  if (first.visibilityKind === 'public') {
    if (kind === 'edited')
      await client.query('DELETE FROM comment_activity_audiences WHERE comment_id=$1 AND kind=$2',[commentId,kind]);
    return;
  }
  await client.query(`INSERT INTO comment_activity_audiences
    (comment_id,issue_id,kind,visibility_kind,visibility_target,visibility_project_id,
      next_visibility_kind,next_visibility_target,next_visibility_project_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
    ON CONFLICT (comment_id,kind) DO UPDATE SET visibility_kind=excluded.visibility_kind,
      visibility_target=excluded.visibility_target,visibility_project_id=excluded.visibility_project_id,
      next_visibility_kind=excluded.next_visibility_kind,next_visibility_target=excluded.next_visibility_target,
      next_visibility_project_id=excluded.next_visibility_project_id`,
  [commentId,issueId,kind,first.visibilityKind,first.visibilityTarget,first.visibilityProjectId,
    second?.visibilityKind ?? 'public',second?.visibilityTarget ?? null,second?.visibilityProjectId ?? null]);
}

export function commentEventAccess(audience:CommentAudience): {commentAccess?:CommentEventAccess} {
  if (audience.visibilityKind === 'public') return {};
  return {commentAccess:{kind:audience.visibilityKind,target:audience.visibilityTarget,projectId:audience.visibilityProjectId!}};
}

export async function readableCommentEvent(client:IssueConnection, person:string, issueId:string, commentId:string,
  snapshot?:CommentEventAccess, deleted = false, next?:CommentEventAccess, observed?:CommentEventAccess,
) {
  const {rows:[row]} = await client.query<{readable:boolean}>(`WITH ${commentIssueAudience('$1','$3::uuid')} SELECT
    ${commentEventAudienceSql('$3::uuid','$2::uuid','$4::jsonb','$5::boolean','keys')}
    AND ${commentEventSnapshotSql('$6::jsonb','keys')}
    AND ${commentEventSnapshotSql('$7::jsonb','keys')} AS readable FROM comment_audience`,
  [person,commentId,issueId,snapshot ? JSON.stringify(snapshot) : null,deleted,next ? JSON.stringify(next) : null,observed ? JSON.stringify(observed) : null]);
  return row?.readable === true;
}

export {commentAudienceSql,commentEventAudienceSql,commentEventSnapshotSql};
