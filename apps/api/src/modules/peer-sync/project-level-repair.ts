import {applyImportedSecurityLevels} from '../issues';
import type {Database} from '../../core';

export function repairInheritedLevels(db:Database) {
  return db.transaction(async tx=>{
    const {client}=tx;
    // The idle poll reads only the queue. Issue rows are read once there is work.
    const {rows:queued}=await client.query<{id:string}>(
      'SELECT issue_id AS id FROM peer_project_subtask_repairs ORDER BY issue_id LIMIT 100 FOR UPDATE SKIP LOCKED');
    if (!queued.length) return false;
    const {rows}=await client.query<{id:string;project:string}>('SELECT id,project_id AS project FROM issues WHERE id=ANY($1) ORDER BY id',
      [queued.map(row=>row.id)]);
    if (!rows.length) return false;
    const ids=rows.map(row=>row.id),projects=[...new Set(rows.map(row=>row.project))];
    await client.query('SELECT FROM issue_counters WHERE project_id=ANY($1) ORDER BY project_id FOR UPDATE',[projects]);
    // A former subtask has no parent level to restore. Recheck that it still has
    // the transfer level and no hold receipt before processing it as a release.
    const {rows:children}=await client.query<{id:string;project:string;level:string|null;previous:string|null;managed:boolean;wasManaged:boolean;own:boolean}>(`
      SELECT c.id,c.project_id AS project,p.security_level_id AS level,h.previous_level_id AS previous,coalesce(l.system_managed,false) AS managed,
        EXISTS(SELECT FROM permission_levels WHERE id=c.security_level_id AND system_managed) AS "wasManaged",
        EXISTS(SELECT FROM peer_sync_bindings b JOIN peer_project_issue_access a ON a.binding_id=b.id
          WHERE b.issue_id=c.id AND ((a.restricted AND NOT a.kept_open) OR a.releasing IS NOT NULL)) AS own
      FROM issues c JOIN issue_types t ON t.id=c.type_id LEFT JOIN issues p ON p.id=c.parent_id AND t.subtask
      LEFT JOIN permission_levels l ON l.id=p.security_level_id LEFT JOIN peer_project_held_levels h ON h.issue_id=p.id
      WHERE c.id=ANY($1) AND c.project_id=ANY($2) AND (p.id IS NOT NULL OR (NOT t.subtask
        AND EXISTS(SELECT FROM peer_project_passes WHERE restricted_level_id=c.security_level_id)
        AND NOT EXISTS(SELECT FROM peer_project_held_levels WHERE issue_id=c.id)))
      FOR UPDATE OF c`,[ids,projects]);
    const restore=new Map(projects.map(id=>[id,[] as {id:string;level:string|null}[]]));
    for (const child of children) {
      if (child.managed) {
        await client.query(`INSERT INTO peer_project_held_levels(issue_id,previous_level_id) VALUES($1,$2)
          ON CONFLICT(issue_id) DO UPDATE SET previous_level_id=excluded.previous_level_id
          WHERE peer_project_held_levels.previous_level_id IS DISTINCT FROM excluded.previous_level_id`,[child.id,child.previous]);
      } else if (!child.own) {
        if (child.wasManaged) {
          const pending=await client.query(`INSERT INTO peer_project_issue_access(binding_id,restricted,releasing)
            SELECT b.id,false,gen_random_uuid() FROM peer_sync_bindings b JOIN peer_project_passes p ON p.site_id=b.site_id
            WHERE b.issue_id=$1 AND EXISTS(SELECT FROM peer_sync_items r WHERE r.binding_id=b.id AND r.origin='remote')
            ON CONFLICT(binding_id) DO UPDATE SET releasing=gen_random_uuid(),release_after=NULL RETURNING binding_id`,[child.id]);
          if (pending.rowCount) {
            await client.query(`INSERT INTO peer_project_held_levels(issue_id,previous_level_id) VALUES($1,$2)
              ON CONFLICT(issue_id) DO UPDATE SET previous_level_id=excluded.previous_level_id`,[child.id,child.level]);
            continue;
          }
        }
        await client.query('DELETE FROM peer_project_held_levels WHERE issue_id=$1',[child.id]);
      }
      if (!child.own) restore.get(child.project)!.push({id:child.id,level:child.level});
    }
    for (const [projectId,levels] of restore) await applyImportedSecurityLevels(tx,projectId,levels);
    await client.query('DELETE FROM peer_project_subtask_repairs WHERE issue_id=ANY($1)',[ids]);
    for (const projectId of projects) tx.publish({type:'permissions.changed',payload:{projectId}});
    return true;
  });
}
