import type {Actor, DeliveredEvent} from '@taskcup/shared';
import {visibleIssues, type AccessService, type Database} from '../../core';

export async function visibleDevelopmentEvent(access:AccessService, db:Database, actor:Actor,projectId:string,
  event:Extract<DeliveredEvent,{type:'devops.changed'|'vcs.lifecycle.changed'}>):Promise<DeliveredEvent|undefined> {
  const project = {projectId};
  if (!await access.can(actor,'vcs.view',project,undefined,'read')) return;
  const groups = event.type==='devops.changed' ? event.payload.captures : event.payload.changes;
  const ids = [...new Set(groups.flatMap(group=>group.issueIds))];
  if (!ids.length) return;
  const scope = visibleIssues(access,actor);
  const projectParam = '$'+(scope.values.length+1);
  const idsParam = '$'+(scope.values.length+2);
  const repository = event.type==='vcs.lifecycle.changed' ? [event.payload.repositoryId] : [];
  const mapping = repository.length ? `AND EXISTS (SELECT FROM vcs_repository_projects
    WHERE project_id=${projectParam} AND repository_id=$${scope.values.length+3})` : '';
  const {rows} = await db.pool.query<{id:string}>(`SELECT id FROM (${scope.sql}) visible
    WHERE project_id=${projectParam} AND id=ANY(${idsParam}::uuid[]) ${mapping}`,
  [...scope.values,projectId,ids,...repository]);
  const allowed = new Set(rows.map(({id})=>id));
  if (!allowed.size) return;
  const readable = (issueIds:string[]) => issueIds.filter(id=>allowed.has(id));
  if (event.type==='vcs.lifecycle.changed') {
    const changes = event.payload.changes.map(change=>({...change,issueIds:readable(change.issueIds)}))
      .filter(change=>change.issueIds.length);
    return changes.length ? {...event,payload:{...event.payload,changes}} : undefined;
  }
  const canReadSecurity = event.payload.captures.some(capture=>capture.kind==='vulnerability') &&
    await access.can(actor,'devops.security',project,undefined,'read');
  const captures = event.payload.captures.filter(capture=>capture.kind!=='vulnerability' || canReadSecurity)
    .map(capture=>({...capture,issueIds:readable(capture.issueIds),linkedIssueIds:readable(capture.linkedIssueIds)}))
    .filter(capture=>capture.issueIds.length);
  return captures.length ? {...event,payload:{...event.payload,captures}} : undefined;
}
