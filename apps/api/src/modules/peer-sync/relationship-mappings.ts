import type {Actor,PeerSyncFieldMapping} from '@taskcup/shared';
import type {Transaction} from '../../core';
import type {FoundIssue} from '../issues';
import {attributeAuthor} from './attribution';
import type {MappedValues} from './mapped-fields';
import type {RemoteIssue} from './remote';
import type {Config,PeerSyncStore,SyncSite} from './sync-store';

type Values=PeerSyncFieldMapping['values'];
export type RelationshipMappings=Record<string,Values>;

export async function resolveRelationshipMappings(tx:Transaction,store:PeerSyncStore,site:SyncSite,config:Config,
  actor:Actor,issue:FoundIssue,local:MappedValues|undefined,remote:RemoteIssue):Promise<RelationshipMappings> {
  const result:RelationshipMappings={};
  const assignee=config.fieldMappings?.find(mapping=>mapping.localField==='assigneeId');
  const remoteAssignee=remote.fields.mapped?.assigneeId;
  if (assignee && typeof remoteAssignee==='string' && remote.assignee && !assignee.values.some(value=>value.remoteId===remoteAssignee)) {
    const author=await attributeAuthor(tx,store.access,issue,remote.assignee);
    if (author?.userId && !assignee.values.some(value=>value.localId===author.userId) &&
      await store.access.can({id:author.userId,sessionId:'',sysadmin:false},'issue.assignable',{projectId:issue.projectId},tx.client))
      result.assigneeId=[{localId:author.userId,remoteId:remoteAssignee}];
  }
  const localParent=local?.parentId,remoteParent=remote.fields.mapped?.parentId;
  if (config.fieldMappings?.some(mapping=>mapping.localField==='parentId') &&
    (typeof localParent==='string' || typeof remoteParent==='string')) {
    const visible=store.access.visibleIssues(actor);
    const start=visible.values.length;
    const {rows}=await tx.client.query<Values[number]>(`
      SELECT b.issue_id AS "localId",b.remote_id AS "remoteId" FROM peer_sync_bindings b
      JOIN (${visible.sql}) i ON i.id=b.issue_id AND i.security_level_id IS NULL
      WHERE b.site_id=$${start+1} AND b.state='synced' AND b.remote_id IS NOT NULL
        AND (b.issue_id=$${start+2} OR b.remote_id=$${start+3})`,
    [...visible.values,site.id,typeof localParent==='string'?localParent:null,typeof remoteParent==='string'?remoteParent:null]);
    result.parentId=rows;
  }
  return result;
}
