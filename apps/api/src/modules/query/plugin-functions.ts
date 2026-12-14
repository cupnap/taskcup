import type {Actor} from '@taskcup/shared';
import type {AccessService} from '../../core';
import type {IssueConnection} from '../issues';
import type {NamedField,QueryFieldCatalog,QuerySetFunction,QuerySetFunctionDefinition} from './fields';
import {admittedAccount} from '../../core/selectable-people';
import {pluginArgumentHash} from './plugin-query-cache';

type AppFunction = {installation:string;name:string;key:string;version:string;projects:string[]|null;arity:number;precomputedOnly:boolean|null};
function appFunctions(field:NamedField,functions:readonly AppFunction[]) {
  const additions=new Map<string,QuerySetFunctionDefinition>();
  for (const {installation,name,key,version,projects,arity,precomputedOnly} of functions) {
    const withArguments:QuerySetFunction=({token,args},{bind,invalid,lookup,projectId,seedCandidates,pluginCall})=>{
      const values=args.map(({text})=>text);
      if (values.length!==arity || values.some(value=>value.length>256 || /[\0\p{Cs}]/u.test(value)))
        return invalid('setFunction',{token});
      pluginCall({installation,version,key,name,args:values,...(precomputedOnly && {precomputedOnly})});
      const result=lookup(`SELECT issue_ids FROM plugin_query_precomputations
        WHERE installation_id=${bind(installation)}::uuid AND manifest_version=${bind(version)}
          AND function_key=${bind(key)} AND argument_hash=${bind(pluginArgumentHash(values))}::bytea
          AND arguments=${bind(JSON.stringify(values))}::jsonb AND NOT limit_exceeded AND expires_at>transaction_timestamp()`);
      const ids=`SELECT unnest(issue_ids) AS issue_id FROM ${result}`;
      seedCandidates?.(ids);
      const scope=projects ? `${projectId}=ANY(${bind(projects)}::uuid[])` : 'TRUE';
      return `(CASE WHEN ${scope} AND EXISTS(SELECT FROM ${result}) THEN i.id IN (${ids}) END)`;
    };
    additions.set(name,{
      withArguments,suggestion:name+'('+Array.from({length:arity},()=> '""').join(', ')+')',
      compactRows:true,appProjects:projects,
    });
  }
  return appField(field,new Map([...(field.setFunctions??[]),...additions]),field.completionFunctions);
}

function appField(field:NamedField,setFunctions:NonNullable<NamedField['setFunctions']>,builtins:NamedField['completionFunctions']) {
  const completionFunctions=[...(builtins??[]),...[...setFunctions.values()].flatMap(fn=>
    typeof fn==='object' && fn.appProjects!==undefined && fn.suggestion
      ? [{template:fn.suggestion,operators:['IN','NOT IN'] as const}]
      : [],
  )];
  return {...field,setFunctions,completionFunctions};
}

export async function withPluginQueryFunctions(
  client:IssueConnection,access:AccessService,actor:Actor,catalog:QueryFieldCatalog,
) {
  const visible=access.accessibleProjects(actor,'issue.view','read');
  const {rows}=await client.query<AppFunction>(`
    WITH declarations AS MATERIALIZED (
      SELECT p.id AS installation,p.key,p.manifest,p.project_ids,ARRAY(SELECT policy_app_blocked(p)) AS blocked
      FROM plugin_installations p JOIN users u ON u.id=p.account_id AND ${admittedAccount('u')}
      JOIN api_tokens t ON t.id=p.token_id AND t.owner_id=p.account_id
        AND t.revoked_at IS NULL AND t.expires_at>statement_timestamp() AND cardinality(t.scopes)>0
      WHERE p.enabled AND p.error_code IS NULL AND p.manifest->>'kind'='remote'
        AND jsonb_array_length(p.manifest->'scopes')>0 AND jsonb_array_length(p.manifest->'queryFunctions')>0
    ), visible AS MATERIALIZED (${visible.sql}), scope AS MATERIALIZED (
      SELECT d.*, CASE WHEN d.project_ids IS NOT NULL OR cardinality(d.blocked)>0 THEN ARRAY(
        SELECT v.id FROM visible v
        WHERE (d.project_ids IS NULL OR v.id=ANY(d.project_ids)) AND v.id<>ALL(d.blocked)
        ORDER BY v.id
      ) END AS projects
      FROM declarations d
    )
    SELECT d.installation,d.key||'.'||(f->>'key') AS name,f->>'key' AS key,
      d.manifest->>'version' AS version,d.projects,jsonb_array_length(f->'arguments') AS arity,
      f->'precomputedOnly' = 'true'::jsonb AS "precomputedOnly"
    FROM scope d CROSS JOIN LATERAL jsonb_array_elements(d.manifest->'queryFunctions') f
    WHERE (d.projects IS NULL AND EXISTS (SELECT FROM visible)) OR cardinality(d.projects)>0`,[...visible.values]);
  if (!rows.length) return catalog;
  const result=new Map(catalog);
  for (const name of ['key','issue']) {
    const field=result.get(name);
    if (field) result.set(name,appFunctions(field,rows));
  }
  return result;
}

export function projectPluginQueryFunctions(catalog:QueryFieldCatalog,projects:ReadonlySet<string>) {
  const result=new Map(catalog);
  for (const name of ['key','issue']) {
    const field=result.get(name);
    if (!field?.setFunctions) continue;
    const appTemplates=new Set([...field.setFunctions.values()].flatMap(fn=>
      typeof fn==='object' && fn.appProjects!==undefined ? [fn.suggestion] : [],
    ));
    const builtins=field.completionFunctions?.filter(({template})=>!appTemplates.has(template));
    result.set(name,appField(field,new Map([...field.setFunctions].filter(([,fn])=>{
      if (typeof fn!=='object' || fn.appProjects===undefined) return true;
      const supported=fn.appProjects;
      return projects.size>0 && (!supported || supported.some(project=>projects.has(project)));
    })),builtins));
  }
  return result;
}
