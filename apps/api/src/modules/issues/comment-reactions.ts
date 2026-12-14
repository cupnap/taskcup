import type {IssueComment} from '@taskcup/shared';
import {ApiError} from '../../core';
import type {IssueConnection} from './reader';

type ReactionCount = IssueComment['reactions'][number];

export async function commentReactions(client:IssueConnection, commentIds:readonly string[], actorId:string) {
  const result = new Map<string,ReactionCount[]>();
  if (!commentIds.length) return result;
  const {rows} = await client.query<ReactionCount & {comment_id:string}>(`
    SELECT comment_id,reaction,count(*)::int AS count,bool_or(user_id=$2) AS reacted
    FROM issue_comment_reactions WHERE comment_id=ANY($1::uuid[])
    GROUP BY comment_id,reaction ORDER BY reaction`, [commentIds,actorId]);
  for (const {comment_id,...entry} of rows) {
    const reactions = result.get(comment_id);
    if (reactions) reactions.push(entry);
    else result.set(comment_id,[entry]);
  }
  return result;
}

// The caller holds the comment row lock through the insert and outbox write.
export async function addCommentReaction(client:IssueConnection,commentId:string,actorId:string,reaction:ReactionCount['reaction']) {
  const values = [commentId,actorId,reaction];
  const {rows:[counts]} = await client.query<{mine:number;variety:number;existing:boolean;duplicate:boolean}>(`
    SELECT count(*) FILTER (WHERE user_id=$2)::int AS mine,count(DISTINCT reaction)::int AS variety,
      coalesce(bool_or(reaction=$3),false) AS existing,
      coalesce(bool_or(reaction=$3 AND user_id=$2),false) AS duplicate
    FROM issue_comment_reactions WHERE comment_id=$1`,values);
  if (counts?.duplicate) return false;
  if (counts!.mine>=20) throw new ApiError(409,'CONFLICT','You can add up to 20 different reactions to a comment');
  if (!counts!.existing && counts!.variety>=50) throw new ApiError(409,'CONFLICT','A comment can have up to 50 different reactions');
  await client.query('INSERT INTO issue_comment_reactions(comment_id,user_id,reaction) VALUES($1,$2,$3)',values);
  return true;
}
