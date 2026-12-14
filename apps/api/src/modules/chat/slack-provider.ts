import {Inject,Injectable} from '@nestjs/common';
import {z} from 'zod';
import {ApiError,Database} from '../../core';
import {siteOutbound} from '../../core/outbound';
import {ChatDirectory,chatMissing,type ChatConversation,type ChatInstallationRecord} from './directory';
import {
  slackApp,slackButton,slackChannel,slackSection,slackTeam,slackUser,type SlackLinkEvent,
} from './slack-protocol';
import {ChatProviderRateLimit} from './rate-limit';
import {ChatRateLimitError,retryAfterSeconds,type ChatOutboundMessage,type ChatTransport} from './transport';

export const slackScopes=['commands','chat:write','links:read','links:write','channels:read','groups:read','im:write'] as const;

const slackOAuth=z.object({
  ok:z.literal(true),app_id:slackApp,team:z.object({id:slackTeam}),
  is_enterprise_install:z.literal(false).optional(),
  token_type:z.literal('bot'),scope:z.string(),bot_user_id:slackUser,
  access_token:z.string().regex(/^xoxb-[A-Za-z0-9-]{5,510}$/),
});
const apiStatus=z.object({ok:z.boolean(),error:z.string().optional()});
const openedDm=z.object({channel:z.object({id:slackChannel})});
const channelInfo=z.object({channel:z.object({
  id:slackChannel,is_im:z.boolean().optional(),is_mpim:z.boolean().optional(),
  is_channel:z.boolean().optional(),is_group:z.boolean().optional(),
  is_member:z.boolean().optional(),is_private:z.boolean(),is_ext_shared:z.boolean(),is_org_shared:z.boolean(),
  is_archived:z.boolean(),is_pending_ext_shared:z.boolean().optional(),
  shared_team_ids:z.array(slackTeam).optional(),name:z.string().min(1).max(120).regex(/^[^\0]*$/).optional(),
})});
const memberPage=z.object({
  members:z.array(slackUser).max(200),
  response_metadata:z.object({next_cursor:z.string().max(1024).nullish()}).optional(),
});
const unavailable=new Set(['channel_not_found','not_in_channel','missing_scope','no_permission','is_archived','team_access_not_granted']);

export class SlackGatewayError extends ApiError {
  constructor(readonly unavailableChannel=false) {
    super(502,'CHAT_SLACK_UPSTREAM','Slack did not accept the request');
  }
}

export function slackRedirectUri(id:string) {
  return new URL('/api/chat/slack/'+id+'/oauth/callback',process.env.APP_ORIGIN??'http://localhost:5173');
}

function slackApiOrigin() {
  // The fixture hostname is only selectable in the dedicated Docker test process.
  return process.env.NODE_ENV==='test'&&process.env.TASKCUP_SLACK_TEST_API_ROOT==='http://slack-fixture:9225'
    ? process.env.TASKCUP_SLACK_TEST_API_ROOT : 'https://slack.com';
}

function decode<S extends z.ZodTypeAny>(schema:S,input:unknown):z.output<S> {
  const parsed=schema.safeParse(input);
  if (!parsed.success) throw new SlackGatewayError();
  return parsed.data as z.output<S>;
}

// A plain_text block and a button keep user-supplied titles or templates out of Slack markup.
function messageBlocks(message:ChatOutboundMessage) {
  const blocks:({type:'section';text:{type:'plain_text';text:string};accessory?:ReturnType<typeof slackButton>})[]=[];
  const text=Array.from(message.text);
  for (let i=0;i<text.length;i+=2800) blocks.push(slackSection(text.slice(i,i+2800).join('')));
  if (!blocks.length) blocks.push(slackSection('Taskcup'));
  if (message.url) blocks[0]!.accessory=slackButton(message.url);
  return blocks;
}

@Injectable()
export class ChatSlackProvider implements ChatTransport {
  private readonly apiOrigin=slackApiOrigin();
  private readonly active=new Map<string,Set<{abort:AbortController;revision:number}>>();

  constructor(@Inject(Database) private readonly db:Database,@Inject(ChatDirectory) private readonly directory:ChatDirectory,
    @Inject(ChatProviderRateLimit) private readonly rateLimits:ChatProviderRateLimit) {}

  cancel(id:string,revision:number) {
    for (const {abort,revision:active} of this.active.get(id)??[]) {
      if (active<revision) abort.abort();
    }
  }

  private endpoint(method:string) {
    return new URL('/api/'+method,this.apiOrigin);
  }

  private async request(url:URL,auth:string,signal:AbortSignal,body?:URLSearchParams|Record<string,unknown>,acceptDuplicate=false) {
    let response;
    try {
      response=await siteOutbound(this.db.pool).request(url.href,{
        method:body?'POST':'GET',headers:{authorization:auth,
          ...(body&&{'content-type':body instanceof URLSearchParams?'application/x-www-form-urlencoded;charset=UTF-8':'application/json;charset=UTF-8'})},
        body:body===undefined?undefined:body instanceof URLSearchParams?body.toString():JSON.stringify(body),signal,
      });
    } catch { throw new SlackGatewayError(); }
    if (response.status===429) throw new ChatRateLimitError(retryAfterSeconds(response.headers['retry-after']));
    if (response.status!==200) throw new SlackGatewayError();
    let data:unknown;
    try { data=JSON.parse(response.body.toString('utf8')) as unknown; }
    catch { throw new SlackGatewayError(); }
    const status=decode(apiStatus,data);
    if (!status.ok&&!(acceptDuplicate&&status.error==='duplicate_message')) throw new SlackGatewayError(unavailable.has(status.error??''));
    return data;
  }

  private async botRequest(app:ChatInstallationRecord,method:string,url:URL,signal:AbortSignal,
    body?:Record<string,unknown>,acceptDuplicate=false,beforeSend?:()=>Promise<void>) {
    if (app.provider!=='slack'||!app.tenantId||!app.connected) throw chatMissing();
    const active=this.active.get(app.id)??new Set();
    this.active.set(app.id,active);
    const request={abort:new AbortController(),revision:app.slackRevision};
    active.add(request);
    const runSignal=AbortSignal.any([signal,request.abort.signal]);
    try {
      return await this.rateLimits.run('slack',app.tenantId,method,async()=>{
        const token=await this.directory.slackBotToken(app);
        if (!token || request.abort.signal.aborted) throw chatMissing();
        await beforeSend?.();
        runSignal.throwIfAborted();
        return this.request(url,'Bearer '+token,runSignal,body,acceptDuplicate);
      });
    } finally {
      active.delete(request);
      if (!active.size) this.active.delete(app.id);
    }
  }

  async exchange(app:ChatInstallationRecord,code:string) {
    if (app.provider!=='slack'||!app.clientId) throw chatMissing();
    const secret=await this.directory.secret(app.id,'client');
    if (!secret) throw chatMissing();
    const params=new URLSearchParams({code,redirect_uri:slackRedirectUri(app.id).href});
    const data=await this.request(this.endpoint('oauth.v2.access'),
      'Basic '+Buffer.from(app.clientId+':'+secret).toString('base64'),AbortSignal.timeout(5000),params);
    const grant=decode(slackOAuth,data);
    const scopes=new Set(grant.scope.split(','));
    if (grant.app_id!==app.appId||slackScopes.some(scope=>!scopes.has(scope))) throw new SlackGatewayError();
    return {tenantId:grant.team.id,botId:grant.bot_user_id,token:grant.access_token};
  }

  async directConversation(app:ChatInstallationRecord,user:string) {
    const value=await this.botRequest(app,'conversations.open',this.endpoint('conversations.open'),AbortSignal.timeout(1600),{users:user});
    return decode(openedDm,value).channel.id;
  }

  async openView(app:ChatInstallationRecord,triggerId:string,view:Record<string,unknown>) {
    await this.botRequest(app,'views.open',this.endpoint('views.open'),AbortSignal.timeout(1600),{trigger_id:triggerId,view});
  }

  private async info(app:ChatInstallationRecord,channel:string,signal:AbortSignal) {
    const url=this.endpoint('conversations.info');
    url.searchParams.set('channel',channel);
    try {
      const {channel:info}=decode(channelInfo,await this.botRequest(app,'conversations.info',url,signal));
      if (info.id!==channel||info.is_im||info.is_mpim||!(info.is_channel||info.is_group)||info.is_member===false||
        info.is_archived||info.is_ext_shared||info.is_org_shared||info.is_pending_ext_shared||
        info.shared_team_ids?.some(team=>team!==app.tenantId)) return null;
      return info;
    } catch (error) {
      if (error instanceof SlackGatewayError&&error.unavailableChannel) return null;
      throw error;
    }
  }

  async channelName(app:ChatInstallationRecord,channel:string) {
    const info=await this.info(app,channel,AbortSignal.timeout(1600));
    return info?.is_private ? (info.name??channel) : null;
  }

  async members(app:ChatInstallationRecord,conversation:ChatConversation,signal:AbortSignal) {
    if (conversation.externalUser) return [conversation.externalUser];
    const id=conversation.externalId;
    const info=await this.info(app,id,signal);
    // Workspace members can read public Slack history even without joining the channel.
    if (!info?.is_private) return null;
    const seen=new Set<string>();
    const members=new Set<string>();
    let cursor='';
    try {
      for (let page=0;page<10;page++) {
        const url=this.endpoint('conversations.members');
        url.searchParams.set('channel',id);
        url.searchParams.set('limit','200');
        if (cursor) url.searchParams.set('cursor',cursor);
        const result=decode(memberPage,await this.botRequest(app,'conversations.members',url,signal));
        for (const user of result.members) members.add(user);
        cursor=result.response_metadata?.next_cursor??'';
        if (!cursor) return app.botId&&members.delete(app.botId) ? [...members] : null;
        if (seen.has(cursor)) return null;
        seen.add(cursor);
      }
      return null;
    } catch (error) {
      if (error instanceof SlackGatewayError&&error.unavailableChannel) return null;
      throw error;
    }
  }

  async send(app:ChatInstallationRecord,conversation:ChatConversation,message:ChatOutboundMessage,signal:AbortSignal,
    beforeSend?:()=>Promise<void>) {
    await this.botRequest(app,'chat.postMessage',this.endpoint('chat.postMessage'),signal,{
      channel:conversation.externalId,text:message.text,mrkdwn:false,blocks:messageBlocks(message),
      unfurl_links:false,unfurl_media:false,client_msg_id:message.deliveryId,
    },true,beforeSend);
  }

  async unfurl(app:ChatInstallationRecord,event:Pick<SlackLinkEvent,'channel'|'message_ts'|'unfurl_id'|'source'>,
    unfurls:Record<string,{blocks:unknown[]}>,signal:AbortSignal) {
    const target=event.unfurl_id&&event.source ? {unfurl_id:event.unfurl_id,source:event.source}
      : {channel:event.channel,ts:event.message_ts};
    await this.botRequest(app,'chat.unfurl',this.endpoint('chat.unfurl'),signal,{...target,unfurls});
  }
}
