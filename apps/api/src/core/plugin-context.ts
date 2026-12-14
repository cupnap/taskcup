import type {PoolClient} from 'pg';
import type {Actor,PluginContextQuery,PluginEnvironment,PluginManifest} from '@taskcup/shared';
import type {AccessService} from './access';
import type {Database} from './database';
import {notFound} from './errors';

export async function pluginAdminScope(access:AccessService,actor:Actor,db:Pick<PoolClient,'query'>) {
  if (await access.can(actor,'plugins.manage',{},db)) return {sql:'TRUE',values:[] as unknown[]};
  const projects=access.accessibleProjects(actor,'project.members.manage','read');
  return {
    sql:`p.project_ids IS NOT NULL AND p.project_ids <@ ARRAY(SELECT id FROM (${projects.sql}) allowed)`,
    values:projects.values as unknown[],
  };
}
// An app performs a UI action with its own credential. The person acting needs the right
// that the slot implies: issue edit for issue and project slots, plugin administration for admin pages.
// Global pages and dashboard widgets have no project of their own, so the person must edit issues in a project the app serves.
export async function invocablePluginActions(db:Database,access:AccessService,actor:Actor,context:PluginContextQuery,
  installations:readonly string[]):Promise<ReadonlySet<string>> {
  const {projectId,issueId,slot}=context;
  if (projectId || issueId || slot==='admin.page') {
    const allowed=slot==='admin.page' ? await access.can(actor,'plugins.manage')
      : await access.can(actor,'issue.edit',{projectId,issueId},undefined,'write');
    return new Set(allowed===true ? installations : []);
  }
  const editable=access.accessibleProjects(actor,'issue.edit');
  const {rows}=await db.pool.query<{id:string}>(`WITH editable AS MATERIALIZED (SELECT id FROM (${editable.sql}) e)
    SELECT p.id FROM plugin_installations p WHERE p.id=ANY($${editable.values.length+1}::uuid[]) AND EXISTS (
      SELECT FROM editable e WHERE (p.project_ids IS NULL OR e.id=ANY(p.project_ids)) AND e.id NOT IN (SELECT policy_app_blocked(p)))`,
  [...editable.values,installations]);
  return new Set(rows.map(({id})=>id));
}
// The app learns who acted only where that person's right was checked against a project or issue.
export function pluginActionActor(actor:Actor,{projectId,issueId}:PluginContextQuery) {
  return projectId || issueId ? {accountId:actor.id} : {};
}
export type ModuleRow={
  installationId:string;pluginKey:string;key:string;manifest:PluginManifest;environment:PluginEnvironment;
  module:PluginManifest['modules'][number];
};
export function visiblePluginInstallations(access:AccessService,actor:Actor,projectId?:string) {
  const visible=access.accessibleProjects(actor,'project.view','read');
  const project='$'+(visible.values.length+1)+'::uuid';
  return {
    sql:`FROM plugin_installations p JOIN users u ON u.id=p.account_id AND u.active
      WHERE p.enabled AND (${project} IS NULL OR ${project} NOT IN (SELECT policy_app_blocked(p)))
      AND (p.environment='production' OR ${project} IS NOT NULL)
      AND (p.project_ids IS NULL OR EXISTS (
        SELECT 1 FROM (${visible.sql}) projects WHERE projects.id=ANY(p.project_ids)
        AND CASE WHEN ${project} IS NULL THEN projects.id NOT IN (SELECT policy_app_blocked(p)) ELSE projects.id=${project} END))`,
    values:[...visible.values,projectId??null],
  };
}

export async function visiblePluginModules(db:Pick<Database,'pool'>,access:AccessService,actor:Actor,context:PluginContextQuery,allIssueSlots=false) {
  let type:string|null=null;
  const {issueId,projectId,slot}=context;
  if (issueId) {
    const visible=access.visibleIssues(actor);
    const n=visible.values.length;
    const {rows:[issue]}=await db.pool.query<{type_id:string}>(
      `SELECT i.type_id FROM (${visible.sql}) v JOIN issues i ON i.id=v.id WHERE i.id=$${n+1} AND i.project_id=$${n+2}`,
      [...visible.values,issueId,projectId]);
    if (!issue) throw notFound();
    type=issue.type_id;
  } else if (projectId) await access.requireProject(actor,'project.view',projectId,undefined,undefined,'read');
  if (slot==='admin.page' && !await access.can(actor,'plugins.manage')) throw notFound();
  const visible=visiblePluginInstallations(access,actor,projectId);
  const n=visible.values.length;
  const contextualSlots=allIssueSlots?['issue.panel','issue.action','issue.glance','issue.activity','issue.fullscreen','issue.designs','issue.related','issue.link']:[slot];
  return {
    sql:`SELECT p.id AS "installationId",p.key AS "pluginKey",p.manifest,p.environment,m AS module,m->>'key' AS key
      FROM (SELECT p.* ${visible.sql}) p CROSS JOIN LATERAL jsonb_array_elements(p.manifest->'modules') m
      WHERE m->>'slot'=ANY($${n+1}::text[])
        AND ((m#>>'{condition,projectId}') IS NULL OR (m#>>'{condition,projectId}')=$${n}::uuid::text)
        AND ((m#>>'{condition,issueTypeId}') IS NULL OR (m#>>'{condition,issueTypeId}')=$${n+2}::text)`,
    values:[...visible.values,contextualSlots,type],
  };
}


export async function requirePluginModule(db:Pick<Database,'pool'>,access:AccessService,actor:Actor,context:PluginContextQuery,
  installation:string,key:string,version:string) {
  const source=await visiblePluginModules(db,access,actor,context);
  const n=source.values.length;
  const {rows:[row]}=await db.pool.query<ModuleRow>(
    `SELECT * FROM (${source.sql}) x WHERE x."installationId"=$${n+1} AND x.key=$${n+2} AND x.manifest->>'version'=$${n+3}
      AND x.module ? 'url'`,
    [...source.values,installation,key,version],
  );
  if (!row) throw notFound();
  return row;
}
