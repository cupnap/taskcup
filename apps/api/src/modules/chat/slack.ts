import {Controller,Get,Header,HttpCode,Inject,Post,Req,Res} from '@nestjs/common';
import {taskcupUnion,taskcupRecord,urlCheck,idSchema} from '@taskcup/shared';
import type {Request,Response} from 'express';
import {z} from 'zod';
import {AccessService,ApiError,parse,Require,SessionOnly,SignedPublic,UnscopedParams,type ActorRequest} from '../../core';
import {FixedReadQuota} from '../../core/api-admission';
import {auditContext,clientFamily} from '../../core/audit';
import {clientAddress} from '../../core/client-address';
import {ApiAdditionalResponse,ApiBody,ApiBodyMediaType,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {ChatBot,parseChatCommand,type ChatReply} from './bot';
import {acceptsTenant,ChatDirectory,chatMissing,type ChatInstallationRecord,type ChatOrigin} from './directory';
import {
  createShortcut,createView,requestFormSchema,requestJsonSchema,slackButton,slackCommand,slackEvent,slackForm,slackInteraction,
  slackJson,slackLinkEvent,slackModalMetadata,slackPlain,slackSection,slackTokensRevoked,urlChallenge,verifiedSlackBody,
} from './slack-protocol';
import {ChatSlackProvider,slackRedirectUri,slackScopes} from './slack-provider';
import {ChatSlackUnfurls} from './slack-unfurls';
import {chatCopy} from './locale';
import type {ChatMessages} from './messages';

const blank=z.object({}).strict().optional();
const oauthQuery=z.object({
  state:z.string().regex(/^[A-Za-z0-9_-]{32}$/),code:z.string().min(1).max(1024).regex(/^[A-Za-z0-9._-]+$/).optional(),
  error:z.string().min(1).max(128).optional(),
}).strict().refine(query=>!!query.code!==!!query.error);
const replySchema=z.object({response_type:z.literal('ephemeral'),text:z.string(),mrkdwn:z.literal(false),
  blocks:z.array(z.unknown()),unfurl_links:z.literal(false),unfurl_media:z.literal(false)});
const oauthStartResponse=z.object({url:z.string().check(urlCheck)});
const eventResponse=taskcupUnion([urlChallenge.pick({challenge:true}),z.object({}).strict()]);
const interactionResponse=taskcupUnion([replySchema,z.object({response_action:z.enum(['errors','update','clear']),
  errors:taskcupRecord(z.string(),z.string()).optional(),view:z.unknown().optional()}),z.object({}).strict()]);

function section(reply:ChatReply) {
  const text=slackSection(reply.code?reply.text+' '+reply.code:reply.text);
  return reply.issue ? {...text,accessory:slackButton(reply.issue.url)} : text;
}
function ephemeral(reply:ChatReply):z.infer<typeof replySchema> {
  return {response_type:'ephemeral',text:reply.code?reply.text+' '+reply.code:reply.text,mrkdwn:false,
    blocks:[section(reply)],unfurl_links:false,unfurl_media:false};
}
function inputBlock(id:string,label:string,max:number,options:{multiline?:boolean;initialValue?:string;optional?:boolean}={}) {
  return {type:'input',block_id:id,label:slackPlain(label),optional:options.optional??false,
    element:{type:'plain_text_input',action_id:'value',max_length:max,
      ...(options.multiline&&{multiline:true}),...(options.initialValue&&{initial_value:options.initialValue})}};
}

function composeIssue(origin:ChatOrigin,text:string,words:ChatMessages) {
  const summary=text.split(/[\r\n]+/).map(line=>line.trim()).find(Boolean);
  return {type:'modal',callback_id:createView,private_metadata:JSON.stringify({user:origin.externalUser,channel:origin.externalId}),
    title:slackPlain(words.modalTitle),submit:slackPlain(words.submit),close:slackPlain(words.cancel),blocks:[
      inputBlock('project',words.project,10),
      inputBlock('title',words.summary,255,{initialValue:summary?.slice(0,255)}),
      inputBlock('description',words.description,3000,{initialValue:text.slice(0,3000),multiline:true,optional:true}),
    ]};
}

function requestBody(req:Request,raw:unknown,secret:string,media:string) {
  if (!req.is(media)) throw new ApiError(415,'UNSUPPORTED_MEDIA_TYPE','Invalid Slack content type');
  return verifiedSlackBody(req,raw,secret);
}

@Controller()
export class ChatSlackOAuthController {
  constructor(@Inject(ChatDirectory) private readonly directory:ChatDirectory,@Inject(ChatSlackProvider) private readonly slack:ChatSlackProvider,
    @Inject(AccessService) private readonly access:AccessService) {}

  @Post('admin/chat/installations/:chatInstallationId/slack/oauth')
  @Require('chat.admin') @SessionOnly() @UnscopedParams('chatInstallationId')
  @HttpCode(200) @Header('Cache-Control','no-store') @ApiResponse(oauthStartResponse)
  async start(@Req() req:ActorRequest,@ApiParam('chatInstallationId',idSchema) id:string,@ApiBody(blank) body:unknown) {
    parse(blank,body);
    const {app,state}=await this.directory.startSlackOAuth(req.actor,parse(idSchema,id));
    const url=new URL('https://slack.com/oauth/v2/authorize');
    url.search=new URLSearchParams({
      client_id:app.clientId!,scope:slackScopes.join(','),state,redirect_uri:slackRedirectUri(app.id).href,
      ...(app.tenantId&&{team:app.tenantId}),
    }).toString();
    return {url:url.href};
  }

  @Get('chat/slack/:chatInstallationId/oauth/callback')
  @Require('chat.admin') @SessionOnly() @UnscopedParams('chatInstallationId')
  @FixedReadQuota('Slack OAuth callback redirect without a data body')
  @HttpCode(303) @Header('Cache-Control','no-store') @ApiResponse(z.void()) @ApiAdditionalResponse(400,404,502)
  async callback(@Req() req:ActorRequest,@Res() res:Response,@ApiParam('chatInstallationId',idSchema) input:unknown,
    @ApiQuery(oauthQuery) query:unknown) {
    const id=parse(idSchema,input);
    const {state,code}=parse(oauthQuery,query);
    const app=await this.directory.installation(id);
    if (app.provider!=='slack') throw chatMissing();
    await this.directory.consumeSlackOAuth(req.actor,id,state);
    if (!code) return res.redirect(303,'/admin/chat?slack=denied');
    const grant=await this.slack.exchange(app,code);
    const live=await this.access.authenticate(req.get('cookie'),false);
    if (!live||live.sessionId!==req.actor.sessionId||!await this.access.can(live,'chat.admin')) throw chatMissing();
    await auditContext.run({
      action:'chat.admin',actorId:live.id,via:'session',credentialId:null,objectId:id,projectId:null,
      ip:await clientAddress(req),userAgent:clientFamily(req.get('user-agent')),
      details:{method:'GET',route:'/chat/slack/:chatInstallationId/oauth/callback'},
    },()=>this.directory.connectSlack(app,grant.tenantId,grant.botId,grant.token));
    return res.redirect(303,'/admin/chat?slack=connected');
  }
}

@Controller('chat/slack/:chatInstallationId')
export class ChatSlackController {
  constructor(@Inject(ChatDirectory) private readonly directory:ChatDirectory,@Inject(ChatSlackProvider) private readonly slack:ChatSlackProvider,
    @Inject(ChatSlackUnfurls) private readonly unfurls:ChatSlackUnfurls,@Inject(ChatBot) private readonly bot:ChatBot) {}

  private async authenticated(req:Request,id:unknown,raw:unknown,media:string) {
    const app=await this.directory.installation(parse(idSchema,id));
    if (app.provider!=='slack') throw chatMissing();
    const secret=await this.directory.secret(app.id,'signing');
    if (!secret) throw chatMissing();
    return {app,body:requestBody(req,raw,secret,media)};
  }

  private requireWorkspace(app:ChatInstallationRecord,team:string,id?:string) {
    if (!acceptsTenant(app,'slack',team)||(id!==undefined&&id!==app.appId)) throw chatMissing();
  }

  @Post('events') @SignedPublic() @UnscopedParams('chatInstallationId')
  @HttpCode(200) @ApiResponse(eventResponse) @ApiAdditionalResponse(400,401,404,415)
  async events(@Req() req:Request,@ApiParam('chatInstallationId',idSchema) id:unknown,@ApiBody(requestJsonSchema) raw:unknown) {
    const {app,body}=await this.authenticated(req,id,raw,'application/json');
    const value=slackJson(body);
    const challenge=urlChallenge.safeParse(value);
    if (challenge.success) return {challenge:challenge.data.challenge};
    const event=parse(slackEvent,value);
    this.requireWorkspace(app,event.team_id,event.api_app_id);
    const type=event.event.type;
    if (type==='app_uninstalled' || type==='tokens_revoked') {
      const bots=type==='tokens_revoked'?parse(slackTokensRevoked,event.event).tokens.bot??[]:null;
      const revision=await this.directory.disconnectSlack(app,event.event_id,event.event_time,bots);
      if (revision!==undefined) this.slack.cancel(app.id,revision);
    } else if (app.connected && type==='link_shared') {
      await this.unfurls.enqueue(app,event.event_id,parse(slackLinkEvent,event.event));
    }
    return {};
  }

  @Post('commands') @SignedPublic() @UnscopedParams('chatInstallationId')
  @HttpCode(200) @Header('Cache-Control','no-store') @ApiResponse(replySchema) @ApiAdditionalResponse(400,401,404,415,502)
  @ApiBodyMediaType('application/x-www-form-urlencoded')
  async commands(@Req() req:Request,@ApiParam('chatInstallationId',idSchema) id:unknown,@ApiBody(requestFormSchema) raw:unknown) {
    const {app,body}=await this.authenticated(req,id,raw,'application/x-www-form-urlencoded');
    const command=parse(slackCommand,slackForm(body));
    this.requireWorkspace(app,command.team_id,command.api_app_id);
    if (!app.connected) throw chatMissing();
    const action=parseChatCommand(command.text);
    const origin:ChatOrigin={installationId:app.id,externalId:command.channel_id,externalUser:command.user_id,personal:false};
    if (action.kind==='link') origin.personal=await this.slack.directConversation(app,origin.externalUser)===origin.externalId;
    if (action.kind==='channel') {
      const actor=await this.directory.linkedActor(origin);
      if (actor) {
        const name=await this.slack.channelName(app,origin.externalId);
        if (!name) return ephemeral({text:chatCopy(actor.language).cannotRegister});
        origin.name=name;
      }
    }
    return ephemeral(await this.bot.run(origin,'command:'+command.trigger_id,action));
  }

  @Post('interactions') @SignedPublic() @UnscopedParams('chatInstallationId')
  @HttpCode(200) @Header('Cache-Control','no-store') @ApiResponse(interactionResponse) @ApiAdditionalResponse(400,401,404,415,502)
  @ApiBodyMediaType('application/x-www-form-urlencoded')
  async interactions(@Req() req:Request,@ApiParam('chatInstallationId',idSchema) id:unknown,
    @ApiBody(z.object({payload:z.string()})) raw:unknown) {
    const {app,body}=await this.authenticated(req,id,raw,'application/x-www-form-urlencoded');
    const {payload}=parse(z.object({payload:z.string().max(96_000)}),slackForm(body));
    const item=parse(slackInteraction,slackJson(payload));
    this.requireWorkspace(app,item.team.id,item.api_app_id);
    if (item.user.team_id&&item.user.team_id!==app.tenantId) throw chatMissing();
    if (item.type==='block_actions') return {};
    if (!app.connected) throw chatMissing();
    const origin:ChatOrigin={installationId:app.id,externalId:'',externalUser:item.user.id,personal:false};
    const words=chatCopy(await this.directory.language(origin));
    if (item.type==='message_action') {
      if (item.callback_id!==createShortcut) throw chatMissing();
      origin.externalId=item.channel.id;
      await this.slack.openView(app,item.trigger_id,composeIssue(origin,item.message.text??'',words));
      return {};
    }
    const {state,private_metadata,callback_id,id:viewId}=item.view;
    if (callback_id!==createView) throw chatMissing();
    const {user,channel}=parse(slackModalMetadata,slackJson(private_metadata));
    if (user!==origin.externalUser) throw chatMissing();
    origin.externalId=channel;
    const reply=await this.bot.run(origin,'view:'+viewId,{kind:'create',
      project:(state.values.project.value.value??'').trim().toUpperCase(),title:state.values.title.value.value??'',
      description:state.values.description.value.value?.trim()||undefined,
    },{retryRejected:true});
    if (reply.duplicate) return {response_action:'clear'};
    if (!reply.issue) return {response_action:'errors',errors:{project:reply.text}};
    return {response_action:'update',view:{type:'modal',title:slackPlain(words.modalDone),close:slackPlain(words.cancel),blocks:[section(reply)]}};
  }
}
