import {Controller,Header,HttpCode,Inject,Post,Req} from '@nestjs/common';
import {idSchema} from '@taskcup/shared';
import {createHash} from 'node:crypto';
import type {Request} from 'express';
import {z} from 'zod';
import {ApiError,parse,SignedPublic,UnscopedParams} from '../../core';
import {ApiAdditionalResponse,ApiBody,ApiParam,ApiResponse} from '../../core/api-schema';
import {ChatBot,parseChatCommand,taskcupIssueKey,taskcupIssueUrl} from './bot';
import {acceptsTenant,chatMissing,ChatDirectory,type ChatOrigin} from './directory';
import {chatCopy,providerLocale} from './locale';
import type {ChatMessages} from './messages';
import {teamsCardAction} from './teams-card';
import {ChatTeamsJwt,teamsConversationId,teamsTenantId,teamsText} from './teams-protocol';

const data=z.object({
  tenant:z.object({id:teamsTenantId}).optional(),
  channel:z.object({id:teamsConversationId}).optional(),
});
const account=z.object({id:teamsConversationId});
const activitySchema=z.object({
  type:z.string().min(1).max(100),
  id:teamsConversationId,
  serviceUrl:z.string().min(1).max(2048),
  channelId:z.literal('msteams'),
  from:account,
  recipient:account,
  conversation:z.object({id:teamsConversationId,name:teamsText.nullish(),conversationType:z.string().max(32).optional(),
    tenantId:teamsTenantId.optional(),isGroup:z.boolean().optional()}),
  channelData:data.optional(),
  text:teamsText.nullish(),
  name:z.string().max(100).optional(),
  locale:z.string().max(35).nullish(),
  value:z.unknown().optional(),
  entities:z.array(z.object({type:z.string(),mentioned:account.optional()})).max(100).optional(),
});
type Activity=z.infer<typeof activitySchema>;

const queryLink=z.object({url:z.string().min(1).max(2048)});
const createId=z.literal('taskcupCreate');
const fetchTask=z.object({
  commandId:createId,
  messagePayload:z.object({body:z.object({content:teamsText,contentType:z.enum(['text','html'])})}).nullish(),
});
const createTask=z.object({
  commandId:createId,
  data:z.object({project:z.string().trim().regex(/^[A-Za-z][A-Za-z0-9]{1,9}$/),
    title:teamsText.trim().min(1).max(255),description:teamsText.max(20_000).optional()}),
});
const adaptiveContentType='application/vnd.microsoft.card.adaptive';
const jsonResponse=z.object({task:z.unknown().optional(),composeExtension:z.unknown().optional()}).strict().optional();
const adaptiveSchema='https://adaptivecards.io/schemas/adaptive-card.json';

function plainText(text:string) {
  return text.replace(/<(?:br\b[^<>]*|\/p|\/div)>/gi,'\n')
    .replace(/<[^<>]*>/g,'')
    .replace(/&(?:amp|lt|gt|quot|apos|nbsp|#39);/g,entity=>htmlEntities[entity]??entity)
    .trim();
}
const htmlEntities:Record<string,string>={'&amp;':'&','&lt;':'<','&gt;':'>','&quot;':'"','&apos;':"'",'&nbsp;':' ','&#39;':"'"};

function source(activity:Activity,installationId:string):ChatOrigin {
  const {conversation,channelData}=activity;
  const personal=conversation.conversationType==='personal' && conversation.isGroup!==true &&
    conversation.id.startsWith('a:') && !channelData?.channel;
  return {
    installationId,personal,externalId:channelData?.channel?.id??conversation.id,
    externalUser:activity.from.id,serviceUrl:activity.serviceUrl,language:providerLocale(activity.locale),
    ...(!personal && conversation.name ? {name:conversation.name}:{}),
  };
}

function filler(activity:Activity,text:string) {
  return activity.entities?.some(entity=>entity.type==='mention'&&entity.mentioned?.id===activity.recipient.id)
    ? text.replace(/^\s*<at>[^<>]{1,200}<\/at>\s*/i,'') : text.trimStart();
}

function dialogMessage(text:string) {
  return {task:{type:'message',value:text}};
}

function createDialog(label:ChatMessages,body?:z.infer<typeof fetchTask>['messagePayload']) {
  const source=body?.body.content??'';
  const text=body?.body.contentType==='html' ? plainText(source) : source.trim();
  const title=Array.from(text.split(/\r?\n/,1)[0]??'').slice(0,120).join('');
  return {task:{type:'continue',value:{title:label.teamsCreate,height:'medium',width:'medium',card:{
    contentType:adaptiveContentType,content:{
      $schema:adaptiveSchema,type:'AdaptiveCard',version:'1.3',
      body:[
        {type:'Input.Text',id:'project',label:label.project,maxLength:10,isRequired:true,errorMessage:label.project},
        {type:'Input.Text',id:'title',label:label.summary,value:title,maxLength:255,isRequired:true,errorMessage:label.summary},
        {type:'Input.Text',id:'description',label:label.description,value:Array.from(text).slice(0,10_000).join(''),
          isMultiline:true,maxLength:20_000},
      ],
      actions:[{type:'Action.Submit',title:label.submit}],
    },
  }}}};
}

@Controller('chat/teams/:chatInstallationId/activities')
export class ChatTeamsController {
  constructor(@Inject(ChatDirectory) private readonly directory:ChatDirectory,@Inject(ChatTeamsJwt) private readonly jwt:ChatTeamsJwt,
    @Inject(ChatBot) private readonly bot:ChatBot) {}

  @Post()
  @SignedPublic()
  @UnscopedParams('chatInstallationId')
  @Header('Cache-Control','no-store')
  @ApiResponse(jsonResponse)
  @ApiAdditionalResponse(400,401,403,404,503)
  @HttpCode(200)
  async receive(@Req() req:Request,@ApiParam('chatInstallationId',idSchema) rawId:unknown,@ApiBody(activitySchema) raw:unknown) {
    const installationId=parse(idSchema,rawId);
    const activity=parse(activitySchema,raw);
    const installation=await this.directory.installation(installationId);
    if (installation.provider!=='teams') throw chatMissing();
    await this.jwt.authorize(req.get('authorization'),installation.appId,activity.serviceUrl);
    const tenant=activity.channelData?.tenant?.id??activity.conversation.tenantId;
    const serviceTenant=new URL(activity.serviceUrl).pathname.split('/')[2]?.toLowerCase();
    if (!tenant || !acceptsTenant(installation,'teams',tenant) || (serviceTenant && serviceTenant!==tenant) ||
        (activity.conversation.tenantId && activity.conversation.tenantId!==tenant) ||
        activity.recipient.id.toLowerCase()!=='28:'+installation.appId.toLowerCase()) {
      throw new ApiError(403,'CHAT_TEAMS_TENANT','Bot Connector activity is outside this installation');
    }
    const origin=source(activity,installationId);
    const deliveryId=createHash('sha256').update(origin.externalId).update('\0').update(activity.id).digest('hex');
    if (activity.type==='message') {
      const actionFromCard=teamsCardAction(activity.value);
      if (actionFromCard) {
        if (!origin.personal) throw new ApiError(403,'CHAT_TEAMS_PERSONAL','Issue actions require a personal bot conversation');
        await this.bot.run(origin,deliveryId,actionFromCard,{queueReply:true});
        return;
      }
      const text=filler(activity,activity.text??'');
      if (!/^\/taskcup(?:\s|$)/i.test(text)) return;
      const action=parseChatCommand(text.replace(/^\/taskcup\s*/i,''));
      if (origin.personal || action.kind==='channel' || action.kind==='help')
        await this.bot.run(origin,deliveryId,action,{queueReply:true});
      return;
    }
    if (activity.type!=='invoke') return;
    switch (activity.name) {
      case 'composeExtension/fetchTask':
      case 'composeExtensions/fetchTask': {
        const value=parse(fetchTask,activity.value);
        return createDialog(chatCopy(await this.directory.language(origin)),value.messagePayload);
      }
      case 'composeExtension/submitAction':
      case 'composeExtensions/submitAction': {
        const {data}=parse(createTask,activity.value);
        const reply=await this.bot.run(origin,deliveryId,{kind:'create',project:data.project.toUpperCase(),title:data.title,
          ...(data.description?.trim() && {description:data.description})});
        return dialogMessage(reply.issue ? reply.text+' '+reply.issue.key : reply.text);
      }
      case 'composeExtension/queryLink':
      case 'composeExtensions/queryLink': {
        const {url}=parse(queryLink,activity.value);
        // A messaging extension creates a shareable card. Use the shared projection even in a personal composer.
        const key=taskcupIssueKey(url);
        const reply=key ? await this.bot.preview({...origin,personal:false},url) : null;
        if (!reply || !key) return {composeExtension:{type:'result',attachmentLayout:'list',attachments:[]}};
        const label=chatCopy(await this.directory.language(origin));
        const card={contentType:adaptiveContentType,content:{
          $schema:adaptiveSchema,type:'AdaptiveCard',version:'1.3',body:[{type:'TextBlock',text:label.teamsPreview,wrap:true}],
          actions:[{type:'Action.OpenUrl',title:label.open,url:taskcupIssueUrl(key)}],
        }};
        return {composeExtension:{type:'result',attachmentLayout:'list',attachments:[{...card,preview:card}]}};
      }
      default:return;
    }
  }
}
