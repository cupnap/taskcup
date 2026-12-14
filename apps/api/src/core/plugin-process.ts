import type {PluginManifest, PluginProcessModuleKind, WorkflowPluginRule} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {admittedAccount} from './selectable-people';

type Connection = Pick<PoolClient,'query'>;
type Plugin = {id:string;key:string;generation:string;project_ids:string[]|null;manifest:Extract<PluginManifest,{kind:'remote'}>};
export type ProcessReference = {ref:WorkflowPluginRule;kind:PluginProcessModuleKind};
const allKinds:PluginProcessModuleKind[]=['conditions','validators','postFunctions','automationActions'];

function processScope() {
  return `($1::uuid[] IS NOT NULL OR p.project_ids IS NULL)
    AND (p.project_ids IS NULL OR $1::uuid[] <@ p.project_ids)
    AND NOT EXISTS (SELECT FROM unnest($1::uuid[]) required(id) WHERE required.id IN (SELECT policy_app_blocked(p)))`;
}
const currentCredentials=`JOIN users u ON u.id=p.account_id AND ${admittedAccount('u')}
  JOIN api_tokens t ON t.id=p.token_id AND t.owner_id=p.account_id AND t.revoked_at IS NULL AND t.expires_at>statement_timestamp()`;

export function pluginProcessCatalog(projectIds:readonly string[]|null,kinds:readonly PluginProcessModuleKind[]=allKinds) {
  return {
    sql:`SELECT p.key AS "pluginKey",m.entry->>'key' AS "moduleKey",p.id AS "installationId",kind,
      coalesce(m.entry->'title',jsonb_build_object('ru',m.entry->>'key','en',m.entry->>'key')) AS title
      FROM plugin_installations p
      ${currentCredentials}
      CROSS JOIN unnest($2::text[]) k(kind)
      CROSS JOIN LATERAL jsonb_array_elements(p.manifest->'process'->k.kind) m(entry)
      WHERE p.enabled AND p.error_code IS NULL AND p.manifest->>'kind'='remote' AND ${processScope()}`,
    values:[projectIds,kinds],
  };
}

export async function resolvePluginProcesses(client:Connection,projectIds:readonly string[]|null,
  references:readonly ProcessReference[],lock=false) {
  if (!references.length) return [];
  const pluginKeys=[...new Set(references.map(({ref})=>ref.pluginKey))];
  const {rows}=await client.query<Plugin>(`SELECT p.id,p.key,p.manifest,p.project_ids,p.runtime_generation::text AS generation
    FROM plugin_installations p ${currentCredentials}
    WHERE p.key=ANY($2::text[]) AND p.enabled AND p.error_code IS NULL AND p.manifest->>'kind'='remote'
      AND ${processScope()} ORDER BY p.id ${lock?'FOR SHARE OF p':''}`,[projectIds,pluginKeys]);
  const byKey=new Map(rows.map(row=>[row.key,row]));
  const historical=new Map<string,{key:string;baseUrl:string;project_ids:string[]|null}>();
  const replaced=[...new Set(references.flatMap(({ref,kind})=>{
    const current=byKey.get(ref.pluginKey);
    return kind!=='automationActions' && current && ref.installationId && current.id!==ref.installationId
      ? [ref.installationId] : [];
  }))];
  if (replaced.length) {
    const {rows}=await client.query<{id:string;key:string;baseUrl:string;project_ids:string[]|null}>(`
      SELECT DISTINCT ON (installation_id) installation_id AS id,key,manifest->>'baseUrl' AS "baseUrl",project_ids
      FROM plugin_operations
      WHERE installation_id=ANY($1::uuid[]) AND status='done' AND event IN ('installed','updated') AND NOT rotation
        AND manifest->>'kind'='remote'
      ORDER BY installation_id,sequence DESC`,[replaced]);
    for (const row of rows) historical.set(row.id,row);
  }
  return references.map(({ref,kind})=>{
    const plugin=byKey.get(ref.pluginKey);
    if (!plugin) return undefined;
    if (ref.installationId && ref.installationId!==plugin.id) {
      const previous=historical.get(ref.installationId);
      if (kind==='automationActions' || !previous || previous.key!==plugin.key ||
          new URL(previous.baseUrl).origin!==new URL(plugin.manifest.baseUrl).origin ||
          JSON.stringify(previous.project_ids)!==JSON.stringify(plugin.project_ids)) return undefined;
    }
    const module=plugin.manifest.process?.[kind]?.find(item=>item.key===ref.moduleKey);
    return module ? {plugin,module,ref,kind} : undefined;
  });
}
