import {Inject,Injectable} from '@nestjs/common';
import type {PoolClient} from 'pg';
import {pluginQueryBodyBytes,pluginQueryResultSchema,tokenAllows,type Actor,type PluginManifest} from '@taskcup/shared';
import {AccessService,ApiError,Database} from '../../core';
import {integrationSignature} from '../../core/integration-signature';
import {siteOutbound} from '../../core/outbound';
import {pluginSigningKey} from '../../core/plugin-signing';
import {SecretStore} from '../secrets';
import {QueryAdmission} from './admission';
import {pluginQueryCallKey,type PluginQueryCall} from './fields';
import {activePluginQueryRevision,inspectPluginQueryCache,pluginQueryIdentity,restorePluginQueryIssues,writePluginQueryResult} from './plugin-query-cache';

export const maxPluginQueryCalls=8;
export const pluginQueryCallLimit=()=>new ApiError(422,'PLUGIN_QUERY_LIMIT','Too many uncached app functions in one query');
const unavailable=(call:PluginQueryCall)=>'App query function '+call.name+' is temporarily unavailable';
const invalidResult=(call:PluginQueryCall)=>new ApiError(422,'PLUGIN_QUERY_RESULT','App query function '+call.name+' returned an invalid result');

export class MissingPluginQueryResult extends ApiError {
  constructor(readonly calls:readonly PluginQueryCall[]) {
    super(422,'PLUGIN_QUERY_UNAVAILABLE',unavailable(calls[0]!));
  }
}

@Injectable()
export class PluginQueryResolver {
  private readonly inFlight=new Map<string,Promise<void>>();
  private readonly admission=new QueryAdmission(16);
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService,
    @Inject(SecretStore) private readonly secrets:SecretStore) {}

  async requireCached(client: PoolClient, plans: readonly {pluginCalls: readonly PluginQueryCall[]}[], reader:Actor) {
    const calls = plans.flatMap(plan => plan.pluginCalls);
    if (!calls.length) return;
    const distinct = [...new Map(calls.map(call => [pluginQueryCallKey(call), call])).values()];
    const {missing,limitExceeded} = await inspectPluginQueryCache(client, this.access, distinct, reader);
    if (limitExceeded) throw new ApiError(422,'PLUGIN_QUERY_RESULT_LIMIT',
      'The app search function matched more than 20,000 issues, exceeding the result limit.');
    if (missing.length) throw new MissingPluginQueryResult(missing);
  }

  async withResults<T>(read: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const attempted = new Set<string>();
    while (true) {
      try {
        return await read();
      } catch (error) {
        if (!(error instanceof MissingPluginQueryResult) || signal?.aborted) throw error;
        const keys = error.calls.map(pluginQueryCallKey);
        if (keys.some(key => attempted.has(key))) throw error;
        for (const key of keys) attempted.add(key);
        if (attempted.size > maxPluginQueryCalls) throw pluginQueryCallLimit();
        // The query slot and read snapshot are closed while resolving a cache miss.
        await this.resolve(error.calls);
      }
    }
  }

  resolve(calls:readonly PluginQueryCall[]) {
    if (calls.length>maxPluginQueryCalls) throw pluginQueryCallLimit();
    const waitingForApp=calls.filter(call=>call.precomputedOnly);
    if (waitingForApp.length) throw new MissingPluginQueryResult(waitingForApp);
    return Promise.all(calls.map(call=>this.one(call)));
  }

  private async one(call:PluginQueryCall) {
    const key=pluginQueryCallKey(call);
    const current=this.inFlight.get(key);
    if (current) return current;
    const pending=this.computeWhenAdmitted(call).finally(()=>{this.inFlight.delete(key);});
    this.inFlight.set(key,pending);
    return pending;
  }

  private async computeWhenAdmitted(call:PluginQueryCall) {
    const deadline=performance.now()+750;
    if (!await this.admission.acquire(call.installation,deadline)) throw new MissingPluginQueryResult([call]);
    try {await this.compute(call);}
    finally {this.admission.release(call.installation);}
  }

  private async compute(call:PluginQueryCall) {
    if (!(await inspectPluginQueryCache(this.db.pool,this.access,[call])).missing.length) return;
    const target=await this.db.transaction(async ({client})=>{
      const actor=await this.access.pluginServiceActor(call.installation,client);
      if (!actor || !tokenAllows(actor,'issue.view')) return;
      if (await restorePluginQueryIssues(client,this.access,actor,pluginQueryIdentity(call))) return 'restored';
      const {rows:[current]}=await client.query<{manifest:PluginManifest;generation:string}>(`
        SELECT manifest,runtime_generation AS generation FROM plugin_installations
        WHERE id=$1 AND manifest->>'version'=$2`,[call.installation,call.version]);
      if (current?.manifest.kind!=='remote') return;
      const declaration=current.manifest.queryFunctions?.find(({key,arguments:args})=>key===call.key && args.length===call.args.length);
      if (!declaration || declaration.precomputedOnly) return;
      const secret=await this.secrets.read(client,{namespace:'plugin-signing',reference:call.installation});
      if (secret) return {baseUrl:current.manifest.baseUrl,path:declaration.path??'/query-functions/'+call.key,
        generation:current.generation,secret};
    });
    if (target==='restored') return;
    if (!target) throw new MissingPluginQueryResult([call]);
    const body=JSON.stringify({installationId:call.installation,version:call.version,key:call.key,arguments:call.args});
    const signature=integrationSignature(body,Math.floor(Date.now()/1000),[pluginSigningKey(target.secret,'query')]);
    const result=await siteOutbound(this.db.pool).request(new URL(target.path,target.baseUrl).href,{
      method:'POST',body,headers:{'content-type':'application/json','x-taskcup-signature':signature},
      captureBytes:pluginQueryBodyBytes+1,signal:AbortSignal.timeout(750),
    }).catch(()=>{throw new MissingPluginQueryResult([call]);});
    if (result.status!==200) throw new MissingPluginQueryResult([call]);
    let decoded:unknown;
    try {decoded=JSON.parse(result.body.toString('utf8'));}
    catch {throw invalidResult(call);}
    const parsed=pluginQueryResultSchema.safeParse(decoded);
    if (!parsed.success || result.body.length>pluginQueryBodyBytes) throw invalidResult(call);
    await this.db.transaction(async ({client})=>{
      const {rowCount}=await client.query(`
        SELECT 1 FROM plugin_installations WHERE id=$1 AND runtime_generation=$2 AND manifest->>'version'=$3
        FOR NO KEY UPDATE`,[call.installation,target.generation,call.version]);
      if (!rowCount) throw new MissingPluginQueryResult([call]);
      const actor=await this.access.pluginServiceActor(call.installation,client);
      if (!actor || !tokenAllows(actor,'issue.view')) throw new MissingPluginQueryResult([call]);
      const identity=pluginQueryIdentity(call);
      if (await activePluginQueryRevision(client,identity)) return;
      await writePluginQueryResult(client,this.access,actor,identity,call.args,parsed.data.issueIds,'drop');
    });
  }
}
