import {Inject,Injectable,Logger} from '@nestjs/common';
import {oauthApiScopes} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {ApiError,Database} from '../../core';
import {demoMode} from '../../core/demo-mode';
import {lockRegistrationPolicy,trustsDestination} from '../../core/mcp-registration';
import {siteOutbound,type OutboundClient,type OutboundResponse} from '../../core/outbound';
import {defaultClientScopes,registrationRedirects,registrationUri,visibleClientName} from './management-schemas';
import {OAuthManagement} from './management-store';

const maxBytes=5*1024;
const timeoutMs=5000;
const minute=60;
const day=24*60*minute;
// Keep the last valid document through an outage of the client's site, but not indefinitely.
const validSeconds=7*day;

export const documentError=()=>new ApiError(400,'OAUTH_CLIENT_METADATA','Could not load the application description');
const apiErrorCode=(error:ApiError)=>(error.getResponse() as {error:{code:string}}).error.code;
// The message is a code for the server log.
class Unreachable extends Error {}
class Rejected extends Error {}

const document=z.object({
  client_id:z.string(),client_name:visibleClientName,redirect_uris:registrationRedirects.min(1),client_uri:z.unknown().optional(),
  grant_types:z.array(z.string()).default(['authorization_code']),response_types:z.array(z.string()).default(['code']),
  scope:z.string().min(1).max(512).optional(),token_endpoint_auth_method:z.string().optional(),
  token_endpoint_auth_methods_supported:z.array(z.string()).optional(),
  client_secret:z.undefined().optional(),client_secret_expires_at:z.undefined().optional(),
});

function parsedDocument(id:string,response:OutboundResponse) {
  // Only a missing or unacceptable document withdraws the last valid one.
  // Error, maintenance and bot check pages say nothing about it, whatever their status.
  if (response.status===404 || response.status===410) throw new Rejected('STATUS_'+response.status);
  if (response.status!==200) throw new Unreachable('STATUS_'+response.status);
  const type=String(response.headers['content-type']??'').split(';')[0]!.trim().toLowerCase();
  if (type!=='application/json' && !/^application\/[a-z0-9.-]+\+json$/.test(type)) throw new Unreachable('CONTENT_TYPE');
  if (response.body.length>maxBytes) throw new Rejected('SIZE');
  let json:unknown;
  try {json=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(response.body));} catch {throw new Unreachable('MALFORMED_JSON');}
  const result=document.safeParse(json);
  if (!result.success) throw new Rejected('INVALID_'+String(result.error.issues[0]?.path[0]??'document').toUpperCase());
  const data=result.data;
  if (data.client_id!==id) throw new Rejected('CLIENT_ID_MISMATCH');
  const method=data.token_endpoint_auth_method;
  const methods=data.token_endpoint_auth_methods_supported??[method??'none'];
  if ((method!==undefined && !methods.includes(method)) || methods.some(item=>item.startsWith('client_secret')) || !methods.includes('none'))
    throw new Rejected('CLIENT_AUTHENTICATION');
  if (!data.grant_types.includes('authorization_code') || !data.response_types.includes('code')) throw new Rejected('GRANT_TYPE');
  const named=data.scope?.split(' ')??[];
  const known=oauthApiScopes.filter(scope=>named.includes(scope));
  const scopes=known.length?known:defaultClientScopes;
  const uri=registrationUri.safeParse(data.client_uri);
  return {name:data.client_name,redirectUris:data.redirect_uris,clientUri:uri.success?uri.data:null,
    scopes:data.grant_types.includes('refresh_token')?[...scopes,'offline_access' as const]:scopes};
}
export type ClientDocument=ReturnType<typeof parsedDocument>;

function refreshSeconds(header:string|undefined) {
  if (/(?:^|[\s,])no-(?:store|cache)\b/i.test(header??'')) return 5*minute;
  const age=/(?:^|[\s,])max-age=(\d{1,9})/i.exec(header??'')?.[1];
  return age===undefined?60*minute:Math.min(day,Math.max(5*minute,Number(age)));
}

@Injectable()
export class ClientDocuments {
  // Public addresses only: an OUTBOUND_ALLOWLIST entry made for an internal integration does not apply here.
  outbound:Pick<OutboundClient,'request'>;
  private readonly enabled:boolean;
  private readonly reported=new Map<string,number>();
  constructor(@Inject(Database) private readonly db:Database,@Inject(OAuthManagement) private readonly management:OAuthManagement) {
    const setting=process.env.OAUTH_CLIENT_METADATA || 'true';
    if (setting!=='true' && setting!=='false') throw Error('Invalid OAUTH_CLIENT_METADATA');
    this.enabled=setting==='true' && !demoMode();
    this.outbound=siteOutbound(db.pool,{publicOnly:true});
  }

  // Clients that see no support register dynamically instead, so restricted outgoing access keeps them working.
  async supported(db:Pick<PoolClient,'query'>=this.db.pool) {
    if (!this.enabled) return false;
    const {rows:[row]}=await db.query<{open:boolean}>('SELECT cardinality(outgoing_domains)=0 AS open FROM policy_settings');
    return !!row?.open;
  }

  // Anyone can open the authorization page, so only origins trusted for registration are ever contacted.
  async refresh(id:string,source:{ip:string;userAgent:string}) {
    if (!await this.supported() || !await this.trusted(id)) throw documentError();
    const {rows:[cached]}=await this.db.pool.query<{fresh:boolean;usable:boolean}>(`SELECT metadata_valid_until>statement_timestamp() AS usable,
      metadata_refresh_at>statement_timestamp() AND metadata_valid_until>statement_timestamp() AS fresh
      FROM oauth_clients WHERE metadata_url=$1`,[id]);
    if (cached?.fresh) return;
    await this.management.admitRegistration(source.ip,'cimd');
    try {
      const response=await this.fetch(id);
      await this.management.saveDocument(id,parsedDocument(id,response),{refresh:refreshSeconds(response.headers['cache-control']),valid:validSeconds},source);
    } catch(error) {
      const unreachable=error instanceof Unreachable;
      if (!unreachable && !(error instanceof Rejected) && !(error instanceof ApiError && error.getStatus()===400)) throw error;
      this.report(new URL(id).hostname,error instanceof ApiError?apiErrorCode(error):error.message);
      if (unreachable && cached?.usable) return;
      if (!unreachable) await this.db.pool.query(`UPDATE oauth_clients SET metadata_valid_until=statement_timestamp(),
        metadata_refresh_at=statement_timestamp() WHERE metadata_url=$1`,[id]);
      throw documentError();
    }
  }

  // Anyone can repeat a failing request, so the same failure is logged once a minute.
  private report(host:string,errorCode:string) {
    const key=host+' '+errorCode;
    const now=Date.now();
    if (now-(this.reported.get(key)??-Infinity)<60_000) return;
    this.reported.set(key,now);
    Logger.warn({host,errorCode},'OAuthClientDocuments');
  }

  private trusted(id:string) {
    return this.db.transaction(async ({client})=>trustsDestination(id,await lockRegistrationPolicy(client)));
  }

  private async fetch(id:string) {
    try {
      return await this.outbound.request(id,{headers:{accept:'application/json'},maxRedirects:0,captureBytes:maxBytes+1,
        signal:AbortSignal.timeout(timeoutMs)});
    } catch(error) {
      throw error instanceof ApiError?new Unreachable(apiErrorCode(error)):error;
    }
  }
}
