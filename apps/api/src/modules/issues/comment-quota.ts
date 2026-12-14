import {idSchema} from '@taskcup/shared';
import {IssueWriteBudget} from '../../core/api-admission';
import {commentAudienceSql, commentIssueKeys} from '../../core/comment-audience';
import {parse} from '../../core/errors';
import {restEntityRef, resolveRestIds} from '../../core/rest-ids';

export const commentWriteBudget = (parameter:string, rest = false) =>
  IssueWriteBudget(async ({request,connection,issueId,actorId}) => {
    const raw = parse(rest ? restEntityRef : idSchema, request.params[parameter]);
    const id = rest ? (await resolveRestIds(connection,'issue_comments',[raw]))[0] : raw.toLowerCase();
    if (!id) return [];
    const {rows:[comment]} = await connection.query<{author_id:string}>(
      `SELECT c.author_id FROM issue_comments c WHERE c.id=$1 AND c.issue_id=$2
        AND ${commentAudienceSql('c',commentIssueKeys('$3','$2'))}`,[id,issueId,actorId],
    );
    return comment ? [actorId===comment.author_id ? 'comment.edit.own' : 'comment.edit.any'] : [];
  });
