import type { PluginManifest } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { wakeWorkOnCommit, type Transaction } from './database';
import { ApiError } from './errors';
import { admittedAccount } from './selectable-people';
import { positiveSetting } from './token-admission';

type Connection=Pick<PoolClient,'query'>;
export type PluginRuntimeKind='scheduled'|'web'|'queues'|'postFunctions'|'automationActions';
export type RuntimeInstallation={id:string;key:string;manifest:PluginManifest;runtime_generation:string};
export type RuntimeJobInput={
  kind:PluginRuntimeKind;moduleKey:string;payload:string;requestKey?:string;
  actorId?:string;projectId?:string;issueId?:string;
};
const maxPayloadBytes=16*1024;

export function runtimePayload(input:unknown) {
  let encoded:string|undefined;
  try { encoded=JSON.stringify(input); }
  catch { throw new ApiError(400,'INVALID_INPUT','The trigger payload must be a JSON object'); }
  if (encoded===undefined) throw new ApiError(400,'INVALID_INPUT','The trigger payload must be a JSON object');
  if (Buffer.byteLength(encoded)>maxPayloadBytes)
    throw new ApiError(413,'PLUGIN_RUNTIME_SIZE','The trigger payload exceeds 16 KiB');
  return encoded;
}

export function runtimePath(manifest:PluginManifest,kind:PluginRuntimeKind,key:string) {
  if (manifest.kind!=='remote') return;
  const modules=kind==='postFunctions'||kind==='automationActions'?manifest.process?.[kind]:manifest.triggers?.[kind];
  return modules?.find(module=>module.key===key)?.path;
}

// A disabled app keeps its queue parked. An enabled release cancels the work of modules it no longer declares.
export async function refreshRuntimeJobs(client:Connection,id:string,manifest:PluginManifest,enabled:boolean) {
  if (!enabled) {
    await client.query(`UPDATE plugin_runtime_jobs SET runnable=false
      WHERE installation_id=$1 AND state IN ('pending','running') AND runnable`,[id]);
    return [];
  }
  const modules:Array<[PluginRuntimeKind,string]>=[];
  if (manifest.kind==='remote') {
    for (const kind of ['scheduled','web','queues'] as const)
      for (const {key} of manifest.triggers?.[kind]??[]) modules.push([kind,key]);
    for (const kind of ['postFunctions','automationActions'] as const)
      for (const {key} of manifest.process?.[kind]??[]) modules.push([kind,key]);
  }
  const declared=[id,modules.map(([kind])=>kind),modules.map(([,key])=>key)];
  const declaredModule=`EXISTS (SELECT FROM unnest($2::text[],$3::text[]) AS m(kind,key) WHERE m.kind=j.kind AND m.key=j.module_key)`;
  const {rows}=await client.query<{kind:PluginRuntimeKind;moduleKey:string;cancelledJobs:number;issueKeys:string[]}>(`
    WITH cancelled AS (
      UPDATE plugin_runtime_jobs j SET state='cancelled',error_code='PLUGIN_MODULE_REMOVED',lease=NULL,payload='{}',
        finished_at=clock_timestamp()
      WHERE j.installation_id=$1 AND j.state IN ('pending','running') AND NOT ${declaredModule}
      RETURNING j.kind,j.module_key,j.issue_id
    ) SELECT c.kind,c.module_key AS "moduleKey",count(*)::int AS "cancelledJobs",
      coalesce(array_agg(DISTINCT issue.key ORDER BY issue.key) FILTER (WHERE issue.key IS NOT NULL),'{}') AS "issueKeys"
    FROM cancelled c LEFT JOIN LATERAL (
      SELECT p.key||'-'||i.number AS key FROM issues i JOIN projects p ON p.id=i.project_id WHERE i.id=c.issue_id LIMIT 1
    ) issue ON true GROUP BY 1,2 ORDER BY 1,2`,declared);
  const {rowCount}=await client.query(`UPDATE plugin_runtime_jobs j SET runnable=true
    WHERE j.installation_id=$1 AND j.state IN ('pending','running') AND NOT j.runnable AND ${declaredModule}`,declared);
  if (rowCount) wakeWorkOnCommit(client,'plugins.runtime');
  return rows;
}

export async function activeRuntimeInstallation(client:Connection,id:string,key?:string,credentialId?:string) {
  const {rows:[row]}=await client.query<RuntimeInstallation>(`
    SELECT p.id,p.key,p.manifest,p.runtime_generation FROM plugin_installations p
    JOIN users u ON u.id=p.account_id AND ${admittedAccount('u')}
    JOIN api_tokens t ON t.id=coalesce($3::uuid,p.token_id) AND t.owner_id=u.id AND t.revoked_at IS NULL
      AND t.expires_at>statement_timestamp() AND plugin_credential_matches(p,t.id)
    WHERE p.enabled AND p.error_code IS NULL AND
      (p.id=$1 OR p.key=$2) FOR UPDATE OF p FOR SHARE OF u,t`,[key?null:id,key??null,credentialId??null]);
  return row;
}

type RuntimeReceipt={id:string};
export async function insertRuntimeJob(tx:Transaction,app:RuntimeInstallation,input:RuntimeJobInput,background=false) {
  const {client}=tx;
  if (input.requestKey) {
    const {rows:[existing]}=await client.query<RuntimeReceipt>(`
      SELECT id FROM plugin_runtime_jobs WHERE installation_id=$1 AND kind=$2 AND module_key=$3 AND request_key=$4`,
      [app.id,input.kind,input.moduleKey,input.requestKey]);
    if (existing) return existing;
  }
  const {rows:[quota]}=await client.query<{used:number}>(`SELECT count(*)::int AS used FROM plugin_runtime_jobs
    WHERE installation_id=$1 AND state IN ('pending','running')`,[app.id]);
  const maxPending=positiveSetting('PLUGIN_RUNTIME_PENDING_PER_APP',250);
  if (quota && quota.used>=maxPending) {
    if (background) return;
    throw new ApiError(409,'PLUGIN_RUNTIME_QUOTA','The app reached its pending invocation limit');
  }
  const {rows:[job]}=await client.query<RuntimeReceipt>(`
    INSERT INTO plugin_runtime_jobs(installation_id,generation,kind,module_key,request_key,payload,actor_id,project_id,issue_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (installation_id,kind,module_key,request_key) DO NOTHING RETURNING id`,
    [app.id,app.runtime_generation,input.kind,input.moduleKey,input.requestKey??null,input.payload,
      input.actorId??null,input.projectId??null,input.issueId??null]);
  if (!job) {
    const {rows:[existing]}=await client.query<RuntimeReceipt>(`
      SELECT id FROM plugin_runtime_jobs WHERE installation_id=$1 AND kind=$2 AND module_key=$3 AND request_key=$4`,
      [app.id,input.kind,input.moduleKey,input.requestKey]);
    return existing;
  }
  tx.publish({type:'plugins.runtime.queued',payload:{jobId:job.id}});
  return job;
}

type PluginAction={pluginKey:string;kind:'postFunctions'|'automationActions';moduleKey:string;projectId:string;
  issueId:string;actorId:string;config?:Record<string,string>;
  transition?:{sourceStatusId:string;destinationStatusId:string}};
export async function enqueuePluginAction(tx:Transaction,input:PluginAction) {
  const app=await activeRuntimeInstallation(tx.client,'',input.pluginKey);
  if (!app || !runtimePath(app.manifest,input.kind,input.moduleKey)) return false;
  const payload=input.kind==='postFunctions' ? {config:input.config??{},transition:input.transition} : input.config??{};
  return !!await insertRuntimeJob(tx,app,{...input,payload:runtimePayload(payload)},input.kind==='postFunctions');
}

const seconds={fiveMinute:300,hour:3600,day:86400,week:604800};
export async function resetPluginSchedule(client:Connection,id:string,manifest:PluginManifest,enabled:boolean) {
  const triggers=manifest.kind==='remote' && enabled ? manifest.triggers?.scheduled??[] : [];
  const keys=triggers.map(trigger=>trigger.key);
  await client.query('DELETE FROM plugin_schedules WHERE installation_id=$1 AND NOT (key=ANY($2::text[]))',[id,keys]);
  if (!keys.length) return;
  const {rowCount}=await client.query(`
    INSERT INTO plugin_schedules(installation_id,key,interval_seconds,due_at)
    SELECT $1,key,seconds,clock_timestamp()+seconds*interval '1 second'
    FROM unnest($2::text[],$3::integer[]) AS triggers(key,seconds)
    ON CONFLICT(installation_id,key) DO UPDATE SET interval_seconds=excluded.interval_seconds,due_at=excluded.due_at
    WHERE plugin_schedules.interval_seconds<>excluded.interval_seconds`,
    [id,keys,triggers.map(trigger=>seconds[trigger.interval])]);
  if (rowCount) wakeWorkOnCommit(client,'plugins.runtime');
}
