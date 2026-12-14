import {createHash} from 'node:crypto';
import {pluginQueryResultLimit,type Actor} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {ApiError,notFound,type AccessService} from '../../core';
import type {PluginQueryCall} from './fields';

const maxResults=1024;
const maxIssueReferences=500000;
type ResultIdentity=[installation:string,version:string,functionKey:string,argumentHash:Buffer];
type CacheKey=Pick<PluginQueryCall,'installation'|'version'|'key'|'args'>;

export function pluginArgumentHash(args:readonly string[]) {
  return createHash('sha256').update(JSON.stringify(args)).digest();
}

export function pluginQueryIdentity(call:CacheKey):ResultIdentity {
  return [call.installation,call.version,call.key,pluginArgumentHash(call.args)];
}

export async function activePluginQueryRevision(client:PoolClient,identity:ResultIdentity) {
  const {rows:[row]}=await client.query<{revision:string}>(`
    SELECT revision FROM plugin_query_precomputations
    WHERE installation_id=$1 AND manifest_version=$2 AND function_key=$3 AND argument_hash=$4
      AND expires_at>statement_timestamp() FOR UPDATE`,identity);
  return row?.revision;
}

// A call is missing without a stored answer, or when an issue its answer had to leave out is visible to the app again.
export async function inspectPluginQueryCache(client:Pick<PoolClient,'query'>,access:AccessService,calls:readonly PluginQueryCall[],reader?:Actor) {
  const missing:PluginQueryCall[]=[];
  let limitExceeded=false;
  if (!calls.length) return {missing,limitExceeded};
  const {rows}=await client.query<{ordinal:number;unavailable:string[]|null;limit_exceeded:boolean|null;overflow:string[]|null}>(`
    SELECT wanted.ordinal,cached.unavailable_ids AS unavailable,cached.limit_exceeded,
      CASE WHEN cached.limit_exceeded AND $2 THEN cached.issue_ids END AS overflow FROM jsonb_to_recordset($1::jsonb)
      AS wanted(ordinal integer,installation uuid,version text,key text,hash text,args jsonb)
    LEFT JOIN plugin_query_precomputations cached ON cached.installation_id=wanted.installation
      AND cached.manifest_version=wanted.version AND cached.function_key=wanted.key
      AND cached.argument_hash=decode(wanted.hash,'hex') AND cached.arguments=wanted.args
      AND cached.expires_at>transaction_timestamp()
    WHERE cached.installation_id IS NULL OR cached.limit_exceeded OR cardinality(cached.unavailable_ids)>0`,
  [JSON.stringify(calls.map((call,ordinal)=>({...call,ordinal,hash:pluginArgumentHash(call.args).toString('hex')}))),!!reader]);
  for (const {ordinal,unavailable,limit_exceeded,overflow} of rows) {
    const call=calls[ordinal]!;
    if (limit_exceeded) {
      if (!reader) continue;
      // Older publishers supplied only a marker. An explicit limit error needs enough currently visible matches.
      if (overflow && overflow.length>pluginQueryResultLimit &&
        (await visibleReferences(client,access,reader,overflow)).length>pluginQueryResultLimit) limitExceeded=true;
      else missing.push(call);
    } else if (!unavailable) missing.push(call);
    else if (!call.precomputedOnly) {
      const actor=await access.pluginServiceActor(call.installation,client,false);
      if (actor && (await visibleReferences(client,access,actor,unavailable)).length) missing.push(call);
    }
  }
  return {missing,limitExceeded};
}

async function visibleReferences(client:Pick<PoolClient,'query'>,access:AccessService,actor:Actor,issues:readonly string[]) {
  if (!issues.length) return [];
  const visibility=access.visibleIssues(actor);
  const {rows}=await client.query<{id:string}>(`SELECT id FROM (${visibility.sql}) available
    WHERE id=ANY($${visibility.values.length+1}::uuid[])`,[...visibility.values,issues]);
  return rows.map(({id})=>id);
}

// Completes a stored answer with the issues that became visible to the app, without asking the app again.
// The caller locks the owning installation. False means that no answer is stored.
export async function restorePluginQueryIssues(client:PoolClient,access:AccessService,actor:Actor,identity:ResultIdentity) {
  const {rows:[row]}=await client.query<{unavailable:string[]}>(`
    SELECT unavailable_ids AS unavailable FROM plugin_query_precomputations
    WHERE installation_id=$1 AND manifest_version=$2 AND function_key=$3 AND argument_hash=$4
      AND expires_at>statement_timestamp() FOR UPDATE`,identity);
  if (!row) return false;
  const restored=await visibleReferences(client,access,actor,row.unavailable);
  if (restored.length) await client.query(`UPDATE plugin_query_precomputations
    SET issue_ids=issue_ids||$5::uuid[],revision=gen_random_uuid(),
      unavailable_ids=ARRAY(SELECT unnest(unavailable_ids) EXCEPT SELECT unnest($5::uuid[]))
    WHERE installation_id=$1 AND manifest_version=$2 AND function_key=$3 AND argument_hash=$4`,[...identity,restored]);
  return true;
}

// The caller locks the owning installation before reading the revision and writing.
// A search-time answer drops issues the app cannot see, such as trashed ones; a published result must be exact.
export async function writePluginQueryResult(client:PoolClient,access:AccessService,actor:Actor,identity:ResultIdentity,
  args:string[],requested:string[],unavailable:'reject'|'drop',limitExceeded=false) {
  const issues=await visibleReferences(client,access,actor,requested);
  if (unavailable==='reject' && issues.length!==requested.length) throw notFound();
  const visible = new Set(issues);
  // Charge submitted references uniformly, including IDs currently unavailable to the app.
  const dropped=requested.filter(id=>!visible.has(id));
  const {rows:[quota]}=await client.query<{results:number;issues:number}>(`
    SELECT count(*)::integer AS results,coalesce(sum(issue_count+cardinality(unavailable_ids)),0)::integer AS issues
    FROM plugin_query_precomputations WHERE installation_id=$1 AND expires_at>statement_timestamp()
      AND (manifest_version,function_key,argument_hash)<>($2,$3,$4)`,identity);
  if (quota!.results>=maxResults || quota!.issues+requested.length>maxIssueReferences)
    throw new ApiError(413,'PLUGIN_QUERY_QUOTA','App query precomputation capacity exceeded');
  await client.query(`INSERT INTO plugin_query_precomputations
    (installation_id,manifest_version,function_key,argument_hash,arguments,issue_ids,unavailable_ids,limit_exceeded,expires_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,statement_timestamp()+interval '7 days')
    ON CONFLICT(installation_id,manifest_version,function_key,argument_hash)
    DO UPDATE SET arguments=excluded.arguments,issue_ids=excluded.issue_ids,unavailable_ids=excluded.unavailable_ids,expires_at=excluded.expires_at,
      limit_exceeded=excluded.limit_exceeded,revision=excluded.revision`,[...identity,JSON.stringify(args),issues,dropped,limitExceeded]);
}
