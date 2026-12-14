import type {PoolClient} from 'pg';
import type {AutomationStep,CommentEventAccess,CommentVisibility} from '@taskcup/shared';
import {ApiError} from '../../core';
import {safeProperty,type SmartValueScope} from './smart';

// Evaluation and actions share this gate. A new step must declare whether it
// controls execution, posts a reply on the source issue, or has wider effects.
const policy={
  condition:'control',if:'control',lookupIssues:'control',branch:'control',forEach:'control',reFetch:'control',
  comment:'reply',
  edit:'wide',create:'wide',assign:'wide',transition:'wide',extension:'wide',pluginAction:'wide',
  delay:'wide',log:'wide',variable:'wide',lookupTable:'wide',property:'wide',
} as const satisfies Record<AutomationStep['kind'],'control'|'reply'|'wide'>;

export const commentVisibilityError=()=>new ApiError(403,'AUTOMATION_COMMENT_VISIBILITY',
  'This rule step cannot use the triggering comment audience');
export const unavailableCommentCode='AUTOMATION_COMMENT_UNAVAILABLE';

function within(candidate:CommentVisibility,required:CommentVisibility) {
  if (candidate.type===required.type)
    return !('id' in required) || ('id' in candidate && candidate.id.toLowerCase()===required.id);
  return required.type==='internal' && candidate.type==='role' && candidate.id.toLowerCase()==='admin';
}

export function commentStepContext(step:AutomationStep,sourceIssueId:string|null,targetIssueId:string|null,
  restrictions:readonly CommentVisibility[],eventValues:Record<string,unknown>,itemValues:Record<string,unknown>,
):{scope:SmartValueScope;visibility?:CommentVisibility} {
  const action=policy[step.kind];
  let visibility=step.kind==='comment'?step.visibility:undefined;
  const protectedSource=restrictions.length>0;
  if (protectedSource) {
    // Even a fixed mutation or message can disclose that a private event occurred.
    if (action!=='control' && action!=='reply') throw commentVisibilityError();
    if (action==='reply') {
      visibility=(visibility?[visibility]:restrictions).find(candidate=>restrictions.every(required=>within(candidate,required)));
      if (!visibility || !targetIssueId || sourceIssueId!==targetIssueId) throw commentVisibilityError();
    }
  }
  // Resolve roots before the evaluator can read properties, iterate a value or
  // pass it to a function. Control flow can rely on the issue's own data.
  const scope:SmartValueScope=name=>{
    if (Object.hasOwn(itemValues,name)) return safeProperty(itemValues,name);
    if (Object.hasOwn(eventValues,name)) {
      if (protectedSource && action!=='reply') throw commentVisibilityError();
      return safeProperty(eventValues,name);
    }
    return safeProperty(itemValues,name);
  };
  return {scope,visibility};
}

export type CommentSource={issueId:string;commentId:string;event:string;commentAccess?:CommentEventAccess;commentNextAccess?:CommentEventAccess;commentRunAccess?:CommentEventAccess};

export async function commentSourceAudiences(client:PoolClient,source?:CommentSource,current?:CommentVisibility) {
  const restrictions:CommentVisibility[]=current && current.type!=='public' ? [current] : [];
  const groups:string[]=[];
  for (const access of [source?.commentAccess,source?.commentNextAccess,source?.commentRunAccess]) {
    if (!access) continue;
    if (access.kind==='internal') restrictions.push({type:'internal'});
    else if (!access.target) return null;
    else {
      restrictions.push({type:access.kind,id:access.target});
      if (access.kind==='group') groups.push(access.target);
    }
  }
  if (!groups.length) return restrictions;
  const {rows}=await client.query<{id:string}>('SELECT id FROM permission_groups WHERE id=ANY($1::uuid[])',[groups]);
  const existing=new Set(rows.map(({id})=>id));
  return restrictions.map(visibility=>visibility.type==='group' && !existing.has(visibility.id)
    ? {type:'role' as const,id:'admin'} : visibility);
}

// A completion from a private comment is visible in the authorized journal.
// Treating it as a new trigger would lose the originating comment's audience.
export async function restrictedCompletion(client:PoolClient,runId:string,executing:boolean) {
  const {rows:[run]}=await client.query<{source:CommentSource|null}>(`SELECT context->'commentSource' AS source
    FROM automation_runs WHERE id=$1`,[runId]);
  const source=run?.source;
  if (!source) return !run;
  if (source.commentAccess || source.commentNextAccess || source.commentRunAccess) return true;
  if (source.event==='issue.comment.deleted') return false;
  if (executing) await lockCommentSource(client,source.issueId,source.commentId);
  const {rowCount}=await client.query(`SELECT FROM issue_comments WHERE id=$1 AND issue_id=$2 AND visibility_kind='public'`,
    [source.commentId,source.issueId]);
  return !rowCount;
}

export async function lockCommentSource(client:PoolClient,issueId:string,commentId:string) {
  // Comment edits lock the issue first. Hold the source audience steady through
  // the rule's transaction, retrying on a concurrent change.
  await client.query('SELECT id FROM issues WHERE id=$1 FOR UPDATE',[issueId]);
  await client.query('SELECT id FROM issue_comments WHERE id=$1 AND issue_id=$2 FOR SHARE',[commentId,issueId]);
}

export function observedCommentSource(source:CommentSource|undefined,audience:CommentVisibility|undefined,projectId:string) {
  return source && audience && audience.type!=='public' ? {...source,commentRunAccess:{
    kind:audience.type,target:'id' in audience?audience.id:null,projectId,
  }} : source;
}
