import type {Actor,IssueComment} from '@taskcup/shared';
import type {Transaction} from '../../core';
import type {IssueActivity} from '../issues';
import {itemOrigin,receiveItem} from './item-origins';

// Both the import route and the reconciler hold the issue row lock before using this function.
export function receiveComment(tx:Transaction,issueId:string,source:string|undefined,create:()=>Promise<IssueComment>) {
  return receiveItem(tx,'comment',issueId,source,create);
}

export function commentsWithOrigins(tx:Transaction,activity:IssueActivity,actor:Actor,issueKey:string,
  query:{limit:number;cursor?:string},
) {
  return activity.comments(actor,issueKey,query,{connection:tx.client,publicCommentOrigin:itemOrigin('comment','c')});
}
