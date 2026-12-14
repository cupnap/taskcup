import type {Actor} from '@taskcup/shared';
import type {Database,Transaction} from '../../core';

type Subject={projectId:string;issueId:string};
type Source={kind:'assignment';accountId:string}|{kind:'mention';accountIds:string[];commentId:string;text:string;public:boolean};
type Handler=(tx:Transaction,actor:Actor,subject:Subject,source:Source)=>Promise<void>;
const handlers=new WeakMap<Database,Handler>();

export function registerIssueCollaboration(db:Database,handler:Handler) {
  if (handlers.has(db)) throw Error('Issue collaboration is already registered');
  handlers.set(db,handler);
  return ()=>{if (handlers.get(db)===handler) handlers.delete(db);};
}

export function invokeIssueCollaboration(db:Database,tx:Transaction,actor:Actor,subject:Subject,source:Source) {
  if (source.kind==='mention' && !source.accountIds.length) return;
  return handlers.get(db)?.(tx,actor,subject,source);
}
