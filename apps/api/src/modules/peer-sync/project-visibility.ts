import {applyImportedSecurityLevels} from '../issues';
import type {Transaction} from '../../core';
import type {ProjectDestination} from './project-batch';
import type {SourceIssueIdentity} from './project-source';

type Status=SourceIssueIdentity & {availability:string};
type Target=Pick<ProjectDestination,'siteId'|'projectId'>;

// Ownership of this level is recorded by ID. A project may already have a similarly named local level.
async function restrictedLevel(tx:Transaction,target:Target) {
  const {client}=tx;
  const {rows:[pass]}=await client.query<{id:string|null}>(
    'SELECT restricted_level_id AS id FROM peer_project_passes WHERE site_id=$1 FOR UPDATE',[target.siteId]);
  if (pass?.id) return pass.id;
  const {rows:[level]}=await client.query<{id:string}>(`INSERT INTO permission_levels(project_id,name,principals,system_managed)
    SELECT $1,CASE WHEN EXISTS(SELECT FROM permission_levels WHERE project_id=$1 AND NOT retiring AND name=$2)
      THEN $2||' '||gen_random_uuid()::text ELSE $2 END,
      coalesce((SELECT r.principals FROM projects p JOIN permission_rules r ON r.scheme_id=p.permission_scheme_id
        WHERE p.id=$1 AND r.action='project.update'),'{}'::text[]),true RETURNING id`,[target.projectId,'Source access']);
  await client.query('UPDATE peer_project_passes SET restricted_level_id=$2 WHERE site_id=$1',[target.siteId,level!.id]);
  return level!.id;
}

export async function applySourceLevels(tx:Transaction,target:Target,roots:string[]) {
  if (!roots.length) return;
  const {client}=tx;
  await client.query('SELECT FROM issue_counters WHERE project_id=$1 FOR UPDATE',[target.projectId]);
  const level=await restrictedLevel(tx,target);
  // An imported child can have its own retained details even if only its parent was classified.
  await client.query(`INSERT INTO peer_project_issue_access(binding_id,restricted,releasing)
    SELECT b.id,false,gen_random_uuid() FROM issues i JOIN issue_types t ON t.id=i.type_id AND t.subtask
    JOIN peer_sync_bindings b ON b.issue_id=i.id AND b.site_id=$3 JOIN peer_project_held_levels h ON h.issue_id=i.id
    WHERE i.project_id=$1 AND i.parent_id=ANY($2) AND EXISTS(SELECT FROM peer_sync_items r WHERE r.binding_id=b.id AND r.origin='remote')
      AND NOT EXISTS(SELECT FROM peer_sync_bindings pb JOIN peer_project_issue_access pa ON pa.binding_id=pb.id
        WHERE pb.issue_id=i.parent_id AND ((pa.restricted AND NOT pa.kept_open) OR pa.releasing IS NOT NULL))
    ON CONFLICT(binding_id) DO UPDATE SET releasing=gen_random_uuid(),release_after=NULL
      WHERE (NOT peer_project_issue_access.restricted OR peer_project_issue_access.kept_open) AND peer_project_issue_access.releasing IS NULL`,[target.projectId,roots,target.siteId]);
  const {rows}=await client.query<{id:string;hide:boolean}>(`WITH affected AS (
    SELECT i.id,i.parent_id,t.subtask FROM issues i JOIN issue_types t ON t.id=i.type_id
    WHERE i.project_id=$1 AND (i.id=ANY($2::uuid[]) OR (i.parent_id=ANY($2::uuid[]) AND t.subtask)))
    SELECT a.id,EXISTS(SELECT FROM peer_sync_bindings b JOIN peer_project_issue_access h ON h.binding_id=b.id
      WHERE b.site_id=$3 AND ((h.restricted AND NOT h.kept_open) OR h.releasing IS NOT NULL) AND (b.issue_id=a.id OR (a.subtask AND b.issue_id=a.parent_id))) AS hide FROM affected a`,
  [target.projectId,roots,target.siteId]);
  const hide=rows.filter(i=>i.hide).map(i=>i.id),show=rows.filter(i=>!i.hide).map(i=>i.id);
  if (hide.length) {
    await client.query(`INSERT INTO peer_project_held_levels(issue_id,previous_level_id) SELECT id,security_level_id FROM issues
      WHERE id=ANY($1::uuid[]) ON CONFLICT DO NOTHING`,[hide]);
    await applyImportedSecurityLevels(tx,target.projectId,hide.map(id=>({id,level})));
  }
  if (show.length) {
    const {rows:previous}=await client.query<{id:string;level:string|null}>(`WITH released AS (
      DELETE FROM peer_project_held_levels WHERE issue_id=ANY($1::uuid[]) RETURNING issue_id,previous_level_id)
      SELECT r.issue_id AS id,CASE WHEN t.subtask AND p.id IS NOT NULL THEN effective_issue_security_level(
        CASE WHEN parent.issue_id IS NOT NULL THEN parent.previous_level_id ELSE p.security_level_id END)
        ELSE r.previous_level_id END AS level FROM released r JOIN issues i ON i.id=r.issue_id
      JOIN issue_types t ON t.id=i.type_id LEFT JOIN issues p ON p.id=i.parent_id LEFT JOIN released parent ON parent.issue_id=p.id`,[show]);
    await applyImportedSecurityLevels(tx,target.projectId,previous,level);
  }
  tx.publish({type:'permissions.changed',payload:{projectId:target.projectId}});
}

// A new generation invalidates any audience response obtained for an earlier opening.
export const releaseGeneration=`CASE WHEN EXISTS(SELECT FROM peer_sync_items r
  WHERE r.binding_id=a.binding_id AND r.origin='remote') THEN gen_random_uuid() END`;

export async function reconcileProjectVisibility(tx:Transaction,target:Target,items:Status[]) {
  const hidden=items.filter(i=>i.availability==='restricted'||i.availability==='unavailable').map(i=>i.id);
  const roots:string[]=[];
  if (hidden.length) {
    const {rows}=await tx.client.query<{id:string}>(`WITH marked AS (
      INSERT INTO peer_project_issue_access AS a(binding_id) SELECT b.id FROM peer_sync_bindings b JOIN issues i ON i.id=b.issue_id
      WHERE b.site_id=$1 AND b.remote_id=ANY($2) AND i.project_id=$3 ON CONFLICT(binding_id) DO UPDATE
      SET restricted=true,releasing=CASE WHEN a.kept_open THEN ${releaseGeneration} END,release_after=NULL
      WHERE NOT a.restricted OR a.releasing IS NOT NULL RETURNING binding_id)
      SELECT b.issue_id AS id FROM marked JOIN peer_sync_bindings b ON b.id=marked.binding_id`,[target.siteId,hidden,target.projectId]);
    roots.push(...rows.map(r=>r.id));
  }
  const visible=items.filter(i=>i.availability==='available').map(i=>i.id);
  if (visible.length) {
    const {rows}=await tx.client.query<{id:string}>(`UPDATE peer_project_issue_access a SET restricted=false,release_after=NULL,releasing=${releaseGeneration} FROM peer_sync_bindings b
      WHERE a.binding_id=b.id AND b.site_id=$1 AND b.remote_id=ANY($2) AND a.restricted RETURNING b.issue_id AS id`,[target.siteId,visible]);
    roots.push(...rows.map(r=>r.id));
  }
  await applySourceLevels(tx,target,roots);
}

export async function unverifiedRestrictions(tx:Transaction,target:Target,after:string) {
  const {rows}=await tx.client.query<{id:string;binding:string}>(`SELECT b.remote_id AS id,b.id AS binding FROM peer_sync_bindings b
    WHERE b.site_id=$1 AND b.state='remote-unavailable' AND b.remote_id>$2 AND NOT EXISTS(
      SELECT FROM peer_project_issue_access h WHERE h.binding_id=b.id AND h.restricted)
    ORDER BY b.remote_id LIMIT 500`,[target.siteId,after]);
  return rows;
}

export async function restrictImportedPair(tx:Transaction,site:{id:string;projectId:string},binding:{remoteId:string|null;remoteKey:string|null}) {
  if (!binding.remoteId || !binding.remoteKey) return;
  if (!(await tx.client.query('SELECT FROM peer_project_passes WHERE site_id=$1 FOR UPDATE',[site.id])).rowCount) return;
  // A pair poll can confirm a restriction while a project page still has an older response in flight.
  await tx.client.query(`UPDATE peer_project_passes SET lease=NULL,lease_until=NULL,ready_at=now()
    WHERE site_id=$1 AND lease IS NOT NULL`,[site.id]);
  await reconcileProjectVisibility(tx,{siteId:site.id,projectId:site.projectId},[
    {id:binding.remoteId,key:binding.remoteKey,availability:'restricted'},
  ]);
}
