import {taskcupPipeline,  taskcupNumber } from '@taskcup/shared';
import {Inject, Injectable} from '@nestjs/common';
import {createPublicKey,verify,type KeyObject} from 'node:crypto';
import {z} from 'zod';
import {ApiError,Database,parse} from '../../core';
import {siteOutbound,type OutboundOptions} from '../../core/outbound';
import {outboundUrl} from '../../core/outbound-policy';

const login='https://login.botframework.com';
const issuer='https://api.botframework.com';
const keyPath='/v1/.well-known/keys';
const skewSeconds=300;
const refreshInterval=60_000;
const keyLifetimeMs=24*60*60*1000;
const metadataSchema=z.object({
  issuer:z.literal(issuer),
  jwks_uri:z.literal(login+keyPath),
  id_token_signing_alg_values_supported:z.array(z.string()).max(10).refine(list=>list.includes('RS256')),
});
const encoded=z.string().regex(/^[A-Za-z0-9_-]+$/);
const kidSchema=z.string().min(1).max(200).regex(/^[\x21-\x7e]+$/);
const keySchema=z.object({
  keys:z.array(z.object({kty:z.string(),use:z.string().optional(),kid:kidSchema,alg:z.string().optional(),
    n:encoded.max(2048).optional(),e:encoded.max(16).optional(),endorsements:z.array(z.string()).max(200).optional()})).max(100),
});
const headerSchema=z.object({alg:z.literal('RS256'),kid:kidSchema});
const claimsSchema=z.object({
  iss:z.literal(issuer),aud:z.string(),
  exp:taskcupNumber().int().safe(),nbf:taskcupNumber().int().safe(),iat:taskcupNumber().int().safe().optional(),
  serviceurl:z.string().optional(),serviceUrl:z.string().optional(),
});
type Key={key:KeyObject;teams:boolean};

const rejected=()=>new ApiError(401,'CHAT_TEAMS_AUTH','Invalid Bot Connector authorization');
export const teamsUnavailable=()=>new ApiError(503,'CHAT_TEAMS_UNAVAILABLE','Microsoft Teams is unavailable');

@Injectable()
export class ChatTeamsHttp {
  constructor(@Inject(Database) private readonly db:Database) {}
  request(url:string,options:OutboundOptions) {
    return siteOutbound(this.db.pool).request(url,{...options,maxRedirects:0});
  }
}

function jsonBody(body:Buffer):unknown {
  try {return JSON.parse(body.toString('utf8')) as unknown;}
  catch {throw teamsUnavailable();}
}
export async function teamsJson(http:ChatTeamsHttp,url:string,options:OutboundOptions) {
  const response=await http.request(url,options).catch(()=>{throw teamsUnavailable();});
  if (response.status<200 || response.status>=300) throw teamsUnavailable();
  return jsonBody(response.body);
}

function jwtJson(input:string):unknown {
  try {
    const bytes=Buffer.from(input,'base64url');
    if (bytes.toString('base64url')!==input) throw rejected();
    return JSON.parse(bytes.toString('utf8')) as unknown;
  } catch {throw rejected();}
}

export function teamsServiceUrl(serviceUrl:string) {
  let url:URL;
  try {url=outboundUrl(serviceUrl);} catch {throw rejected();}
  // Channel-bound credentials are sent only to public-cloud Connector origins.
  if (url.protocol!=='https:' || url.port || url.search || url.hash ||
    !['smba.trafficmanager.net','smba.infra.teams.microsoft.com'].includes(url.hostname) ||
    !/^\/(?:[a-zA-Z0-9-]+(?:\/[a-fA-F0-9-]{36})?\/?)?$/.test(url.pathname)) throw rejected();
  if (!url.pathname.endsWith('/')) url.pathname+='/';
  return url;
}

@Injectable()
export class ChatTeamsJwt {
  private keys=new Map<string,Key>();
  private lastUpdated=0;
  private lastAttempt=0;
  private refreshing?:Promise<void>;

  constructor(@Inject(ChatTeamsHttp) private readonly http:ChatTeamsHttp) {}

  private async refresh() {
    try {
      const options={signal:AbortSignal.timeout(3000)};
      const metadata=metadataSchema.parse(await teamsJson(this.http,login+'/v1/.well-known/openidconfiguration',options));
      const {keys}=keySchema.parse(await teamsJson(this.http,metadata.jwks_uri,options));
      const next=new Map<string,Key>();
      for (const entry of keys) {
        if (entry.kty!=='RSA' || (entry.use && entry.use!=='sig') || (entry.alg && entry.alg!=='RS256') || !entry.n || !entry.e) continue;
        if (next.has(entry.kid)) throw teamsUnavailable();
        const key=createPublicKey({format:'jwk',key:{kty:'RSA',n:entry.n,e:entry.e}});
        if ((key.asymmetricKeyDetails?.modulusLength??0)<2048) continue;
        next.set(entry.kid,{key,teams:entry.endorsements?.includes('msteams')??false});
      }
      if (!next.size) throw teamsUnavailable();
      this.keys=next;
      this.lastUpdated=Date.now();
    } catch {throw teamsUnavailable();}
  }

  private async key(id:string) {
    const now=Date.now();
    const expired=now-this.lastUpdated>=keyLifetimeMs;
    const known=this.keys.get(id);
    if (!expired && known) return known;
    if (!this.refreshing && now-this.lastAttempt>=refreshInterval) {
      this.lastAttempt=now;
      this.refreshing=this.refresh().finally(()=>{this.refreshing=undefined;});
    }
    await this.refreshing;
    if (Date.now()-this.lastUpdated>=keyLifetimeMs) throw teamsUnavailable();
    return this.keys.get(id);
  }

  async authorize(authorization:string|undefined,appId:string,serviceUrl:string) {
    if (!authorization || authorization.length>16384) throw rejected();
    const match=/^Bearer ([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/i.exec(authorization);
    if (!match) throw rejected();
    const packedHeader=match[1]!,packedClaims=match[2]!,packedSignature=match[3]!;
    const header=headerSchema.safeParse(jwtJson(packedHeader));
    const claims=claimsSchema.safeParse(jwtJson(packedClaims));
    if (!header.success || !claims.success) throw rejected();
    const {aud, exp, nbf, iat, serviceUrl:camel, serviceurl:lower}=claims.data;
    const now=Math.floor(Date.now()/1000);
    if (aud.toLowerCase()!==appId.toLowerCase() || (camel??lower)!==serviceUrl || (camel && lower && camel!==lower) ||
        nbf>now+skewSeconds || exp<=now-skewSeconds || exp<=nbf || (iat!==undefined && iat>now+skewSeconds)) throw rejected();
    teamsServiceUrl(serviceUrl);
    const key=await this.key(header.data.kid);
    const signature=Buffer.from(packedSignature,'base64url');
    if (!key || signature.toString('base64url')!==packedSignature ||
        !verify('RSA-SHA256',Buffer.from(packedHeader+'.'+packedClaims),key.key,signature)) throw rejected();
    if (!key.teams) throw new ApiError(403,'CHAT_TEAMS_ENDORSEMENT','Bot Connector key cannot authenticate Microsoft Teams');
  }
}

export function teamsResponse<T>(schema:z.ZodType<T>,input:unknown) {
  const decoded=schema.safeParse(input);
  if (!decoded.success) throw teamsUnavailable();
  return decoded.data;
}

export const teamsConversationId=z.string().min(1).max(512).regex(/^[A-Za-z0-9:._@=+;-]+$/);
export const teamsText=z.string().max(24_000).regex(/^[^\0]*$/);
export const teamsTenantId=taskcupPipeline(z.string().guid().transform(id=>id.toLowerCase()));
export const teamsCredential=z.string().min(1).max(16_384).regex(/^[A-Za-z0-9._~+\/-]+=*$/);

// Conversation IDs are data, never part of the trusted path or authority.
export function teamsConversationUrl(serviceUrl:string,conversationId:string,suffix:'activities'|'pagedmembers'|'members') {
  const id=parse(teamsConversationId,conversationId);
  if (id==='.' || id==='..') throw rejected();
  return new URL('v3/conversations/'+encodeURIComponent(id)+'/'+suffix,teamsServiceUrl(serviceUrl));
}
