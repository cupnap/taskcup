import { taskcupNumber } from '@taskcup/shared';
import {Inject, Injectable} from '@nestjs/common';
import {z} from 'zod';
import {ApiError} from '../../core';
import {ChatDirectory,type ChatConversation,type ChatInstallationRecord} from './directory';
import {ChatProviderRateLimit} from './rate-limit';
import {teamsIssueAttachment} from './teams-card';
import {
  ChatTeamsHttp,teamsConversationId,teamsConversationUrl,teamsCredential,teamsJson,teamsResponse,teamsUnavailable,
} from './teams-protocol';
import {ChatRateLimitError,retryAfterSeconds,type ChatOutboundMessage} from './transport';

const credentialsSchema=z.object({
  token_type:z.string().refine(value=>value.toLowerCase()==='bearer'),
  expires_in:taskcupNumber().int().positive(),
  access_token:teamsCredential,
});
const member=z.object({id:teamsConversationId,tenantId:z.string().guid().nullable().optional()});
const rosterPage=z.object({members:z.array(member).max(500),continuationToken:z.string().max(4096).nullish()});
const roster=z.array(member).max(500);
const maximumMembers=500;
type Credentials={token:string;until:number};

export class TeamsUncertainError extends Error {
  constructor() { super('Teams did not confirm delivery'); }
}

function deliveryUnconfirmed(error:unknown) {
  if (!(error instanceof ApiError)) return true;
  const body=error.getResponse();
  const code=typeof body==='object' && 'error' in body &&
    typeof body.error==='object' && body.error && 'code' in body.error && body.error.code;
  return code==='OUTBOUND_FAILED' || code==='OUTBOUND_TIMEOUT' || code==='OUTBOUND_SIZE';
}

@Injectable()
export class ChatTeamsProvider {
  private readonly tokens=new Map<string,Credentials>();

  constructor(@Inject(ChatDirectory) private readonly directory:ChatDirectory,
    @Inject(ChatTeamsHttp) private readonly http:ChatTeamsHttp,
    @Inject(ChatProviderRateLimit) private readonly rateLimits:ChatProviderRateLimit) {}

  private async token(app:ChatInstallationRecord,signal:AbortSignal) {
    const cached=this.tokens.get(app.id);
    if (cached && cached.until>Date.now()) return cached.token;
    const secret=await this.directory.secret(app.id,'client');
    if (!secret || !app.tenantId || app.provider!=='teams') throw teamsUnavailable();
    const data=teamsResponse(credentialsSchema,await teamsJson(this.http,
      'https://login.microsoftonline.com/'+encodeURIComponent(app.tenantId)+'/oauth2/v2.0/token',{
        method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},signal,
        body:new URLSearchParams({grant_type:'client_credentials',client_id:app.appId,client_secret:secret,
          scope:'https://api.botframework.com/.default'}).toString(),
      }));
    for (const [id,value] of this.tokens) if (value.until<=Date.now()) this.tokens.delete(id);
    if (this.tokens.size>=128) this.tokens.delete(this.tokens.keys().next().value!);
    this.tokens.set(app.id,{token:data.access_token,until:Date.now()+Math.min(data.expires_in-60,3600)*1000});
    return data.access_token;
  }

  private async authorization(app:ChatInstallationRecord,signal:AbortSignal) {
    return {authorization:'Bearer '+await this.token(app,signal)};
  }

  async send(app:ChatInstallationRecord,conversation:ChatConversation,message:ChatOutboundMessage,signal:AbortSignal,
    beforeSend?:()=>Promise<void>) {
    if (!conversation.serviceUrl || conversation.installationId!==app.id) throw teamsUnavailable();
    const url=teamsConversationUrl(conversation.serviceUrl,conversation.externalId,'activities');
    const headers=await this.authorization(app,signal);
    const attachment=conversation.externalUser && teamsIssueAttachment(message);
    const body=JSON.stringify({
      type:'message',channelId:'msteams',textFormat:'plain',text:message.url ? message.text+'\n'+message.url : message.text,
      locale:message.language,
      from:{id:'28:'+app.appId},conversation:{id:conversation.externalId},
      ...(conversation.externalUser ? {recipient:{id:conversation.externalUser}} : {}),
      ...(attachment && {attachments:[attachment]}),
    });
    return this.rateLimits.run('teams',app.id+':'+conversation.id,'activities',async()=>{
      signal.throwIfAborted();
      await beforeSend?.();
      signal.throwIfAborted();
      const response=await this.http.request(url.href,{
        method:'POST',headers:{...headers,'content-type':'application/json'},signal,body,
      }).catch((error:unknown)=>{
        if (deliveryUnconfirmed(error)) throw new TeamsUncertainError();
        throw teamsUnavailable();
      });
      if (response.status===429) throw new ChatRateLimitError(retryAfterSeconds(response.headers['retry-after']));
      if (response.status===401) this.tokens.delete(app.id);
      if (response.status<200 || response.status>=300) throw teamsUnavailable();
    });
  }

  async members(app:ChatInstallationRecord,conversation:ChatConversation,signal:AbortSignal):Promise<string[]|null> {
    if (!conversation.serviceUrl || conversation.installationId!==app.id) return null;
    const headers=await this.authorization(app,signal);
    const members=new Set<string>();
    const add=(items:z.infer<typeof roster>)=>{
      for (const item of items) {
        if (item.tenantId && item.tenantId.toLowerCase()!==app.tenantId) return false;
        if (item.id==='28:'+app.appId) continue;
        members.add(item.id);
      }
      return members.size<=maximumMembers;
    };
    if (!conversation.externalId.endsWith('@thread.tacv2')) {
      const url=teamsConversationUrl(conversation.serviceUrl,conversation.externalId,'members');
      if (!add(teamsResponse(roster,await teamsJson(this.http,url.href,{headers,signal})))) return null;
      return members.size ? [...members] : null;
    }
    const url=teamsConversationUrl(conversation.serviceUrl,conversation.externalId,'pagedmembers');
    url.searchParams.set('pageSize','100');
    const seen=new Set<string>();
    for (let page=0;page<10;page++) {
      const result=teamsResponse(rosterPage,await teamsJson(this.http,url.href,{headers,signal}));
      if (!add(result.members)) return null;
      const next=result.continuationToken;
      if (!next) return members.size ? [...members] : null;
      if (seen.has(next)) return null;
      seen.add(next);
      url.searchParams.set('continuationToken',next);
    }
    return null;
  }
}
