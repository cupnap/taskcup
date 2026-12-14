import {Inject,Injectable} from '@nestjs/common';
import {taskcupUnion,createIssueCommentSchema,createIssueSchema,idSchema,issueDescriptionSchema,issueKeySchema,projectKeySchema,
  type Actor,type AppLocale} from '@taskcup/shared';
import {z,ZodError} from 'zod';
import {AccessService,ApiError,Database,parse,type Transaction} from '../../core';
import {appendAudit} from '../../core/audit';
import {IssueActivity,IssueReader,Issues,IssueTransitions} from '../issues';
import {ChatDirectory,chatMissing,type ChatOrigin} from './directory';
import {ChatDeliveryQueue} from './delivery-queue';
import {chatCopy} from './locale';
import type {ChatMessages} from './messages';

const line=z.string().trim().min(1).max(300).regex(/^[^\0]*$/);
const body=z.string().trim().min(1).max(30_000).regex(/^[^\0]*$/);
const chatActionSchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('help')}),
  z.object({kind:z.literal('link')}),
  z.object({kind:z.literal('channel'),project:projectKeySchema}),
  z.object({kind:z.literal('view'),key:issueKeySchema}),
  z.object({kind:z.literal('create'),project:projectKeySchema,title:createIssueSchema.shape.title,description:issueDescriptionSchema.optional()}),
  z.object({kind:z.literal('transition'),key:issueKeySchema,statusId:line}),
  z.object({kind:z.literal('assign'),key:issueKeySchema,assigneeId:taskcupUnion([idSchema,z.literal('me')]).nullable()}),
  z.object({kind:z.literal('comment'),key:issueKeySchema,body:createIssueCommentSchema.shape.body}),
  z.object({kind:z.literal('assist'),project:projectKeySchema,text:body}),
]);
export type ChatAction=z.infer<typeof chatActionSchema>;
export type ChatReply={text:string;code?:string;duplicate?:true;issue?:{key:string;title:string;url:string}};
type Options={queueReply?:boolean;retryRejected?:boolean};

const screenRejections=new Set(['SCREEN_FIELD_UNAVAILABLE','SCREEN_FIELD_REQUIRED','WORKFLOW_REQUIRED_FIELD']);
function rejectionText(error:ZodError|ApiError,words:ChatMessages) {
  if (error instanceof ZodError) return words.invalid;
  const body=error.getResponse() as {error?:{code?:string}};
  return screenRejections.has(body.error?.code ?? '') ? words.screen : words.missing;
}

function commandHelp(words:ChatMessages) {
  const project='['+words.project+']';
  const issue='['+words.issueKey+']';
  const commands=['link','channel '+project,'view '+issue,'create '+project+' ['+words.summary+']',
    'transition '+issue+' ['+words.status+']','assign '+issue+' me','comment '+issue+' ['+words.body+']',
    'assist '+project+' ['+words.description+']'];
  return words.help+'\n'+commands.map(command=>'/taskcup '+command).join('\n');
}

export function taskcupIssueUrl(key:string) {
  return new URL('/browse/'+encodeURIComponent(key),process.env.APP_ORIGIN??'http://localhost:5173').toString();
}
export function taskcupIssueKey(input:string) {
  try {
    const url=new URL(input);
    const match=/^\/browse\/([^/]+)\/?$/.exec(url.pathname);
    if (url.username || url.password || url.origin!==new URL(taskcupIssueUrl('TEST-1')).origin || !match) return null;
    const parsed=issueKeySchema.safeParse(decodeURIComponent(match[1]!));
    return parsed.success?parsed.data:null;
  } catch { return null; }
}

export function parseChatCommand(input:string):ChatAction {
  const command=input.trim().replace(/^\/?taskcup(?:\s+|$)/i,'');
  const [,verb='',subject='',text='']=/^(\S+)(?:\s+(\S+)(?:\s+([\s\S]*))?)?$/.exec(command)??[];
  const key=subject.toUpperCase();
  switch (verb.toLowerCase()) {
    case 'channel': return {kind:'channel',project:key};
    case 'link': return {kind:'link'};
    case 'view': return {kind:'view',key};
    case 'create': return {kind:'create',project:key,title:text};
    case 'transition': return {kind:'transition',key,statusId:text};
    case 'assign': return {kind:'assign',key,assigneeId:text==='none'?null:text};
    case 'comment': return {kind:'comment',key,body:text};
    case 'assist': return {kind:'assist',project:key,text};
    default: return {kind:'help'};
  }
}

@Injectable()
export class ChatBot {
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(ChatDirectory) private readonly directory:ChatDirectory,
    @Inject(IssueReader) private readonly reader:IssueReader,
    @Inject(Issues) private readonly issues:Issues,
    @Inject(IssueActivity) private readonly activity:IssueActivity,
    @Inject(IssueTransitions) private readonly transitions:IssueTransitions,
    @Inject(ChatDeliveryQueue) private readonly queue:ChatDeliveryQueue,
  ) {}

  async run(origin:ChatOrigin,deliveryId:string,action:ChatAction,options:Options={}):Promise<ChatReply> {
    const id=parse(z.string().min(1).max(512).regex(/^[^\0]*$/),deliveryId);
    try {
      return await this.db.transaction(async tx=>{
        if (!await this.claim(tx,origin,id)) return this.duplicate(origin,tx);
        const actor=await this.directory.linkedActor(origin,tx.client,true);
        const language=await this.directory.language(origin,tx.client,actor);
        const result=await this.execute(tx,origin,actor,parse(chatActionSchema,action),chatCopy(language));
        if (options.retryRejected && !result.issue) {
          await tx.client.query('DELETE FROM chat_inbound_receipts WHERE installation_id=$1 AND delivery_id=$2',[origin.installationId,id]);
        }
        await this.sendReply(tx,origin,id,result,actor,action,options,language);
        return result;
      });
    } catch (error) {
      if (!(error instanceof ZodError) && (!(error instanceof ApiError) || ![400,403,404,409,422].includes(error.getStatus()))) throw error;
      if (options.retryRejected) {
        const language=await this.directory.language(origin);
        return {text:rejectionText(error as ZodError|ApiError,chatCopy(language))};
      }
      return this.db.transaction(async tx=>{
        if (!await this.claim(tx,origin,id)) return this.duplicate(origin,tx);
        const actor=await this.directory.linkedActor(origin,tx.client,true);
        const language=await this.directory.language(origin,tx.client,actor);
        const reply={text:rejectionText(error as ZodError|ApiError,chatCopy(language))};
        await this.sendReply(tx,origin,id,reply,actor,action,options,language);
        return reply;
      });
    }
  }

  private async duplicate(origin:ChatOrigin,tx:Transaction):Promise<ChatReply> {
    return {text:chatCopy(await this.directory.language(origin,tx.client)).duplicate,duplicate:true};
  }

  private async claim(tx:Transaction,origin:ChatOrigin,id:string) {
    const accepted=await tx.client.query(`
      INSERT INTO chat_inbound_receipts(installation_id,delivery_id)
      SELECT id,$2 FROM chat_installations WHERE id=$1 AND tenant_id IS NOT NULL AND disabled_at IS NULL FOR SHARE
      ON CONFLICT DO NOTHING RETURNING delivery_id`,[origin.installationId,id]);
    return !!accepted.rowCount;
  }

  private async sendReply(tx:Transaction,origin:ChatOrigin,id:string,reply:ChatReply,actor:Actor|null,action:ChatAction,options:Options,language:AppLocale) {
    if (!options.queueReply || (!origin.personal && action.kind!=='help' && action.kind!=='channel')) return;
    const conversation=await this.directory.observe(origin,tx.client);
    const {rows:[link]}=await tx.client.query<{id:string}>(`
      SELECT id FROM chat_links WHERE installation_id=$1 AND external_user=$2 AND conversation_id=$3`,
    [origin.installationId,origin.externalUser,conversation.id]);
    // Unlinked people receive only help and device-link responses. Rich replies are bound to the original link.
    if (reply.issue && !link) return;
    await this.queue.add(tx,{kind:'reply',sourceKey:'reply:'+origin.installationId+':'+id,conversationId:conversation.id,
      ...(actor && {ownerId:actor.id}),linkId:link?.id,...(reply.issue && {issueId:(await this.reader.find(actor!,{key:reply.issue.key},tx.client)).id})},
    {text:reply.text,proofCode:reply.code,url:reply.issue?.url,language});
  }

  private async project(tx:Transaction,actor:Actor,key:string,action:'chat.manage'|'issue.create') {
    const {rows:[project]}=await tx.client.query<{id:string}>('SELECT id FROM projects WHERE key=$1 AND NOT archived',[key]);
    if (!project) throw chatMissing();
    await this.access.requireProject(actor,action,project.id,tx.client);
    return project.id;
  }

  private async execute(tx:Transaction,origin:ChatOrigin,actor:Actor|null,action:ChatAction,words:ChatMessages):Promise<ChatReply> {
    if (action.kind==='help') return {text:commandHelp(words)};
    if (action.kind==='link') return origin.personal ?
      {text:words.linked,code:await this.directory.issueLinkProof(origin,tx.client)} : {text:words.direct};
    if (!actor) return {text:words.unlinked};
    if (action.kind==='channel') {
      if (origin.personal) return {text:words.invalid};
      const projectId=await this.project(tx,actor,action.project,'chat.manage');
      const conversation=await this.directory.observe(origin,tx.client);
      const linked=await tx.client.query(`
        INSERT INTO chat_project_channels(project_id,conversation_id) VALUES($1,$2) ON CONFLICT DO NOTHING`,
      [projectId,conversation.id]);
      if (linked.rowCount) await appendAudit(tx.client,{id:conversation.id},{
        actorId:actor.id,via:'service',credentialId:null,action:'chat.manage',projectId,objectId:conversation.id,
        ip:null,userAgent:'other',details:{method:'POST',route:'/chat/channel'},
      });
      return {text:words.channel};
    }
    if (action.kind==='create' || action.kind==='assist') {
      const projectId=await this.project(tx,actor,action.project,'issue.create');
      if (action.kind==='assist') {
        const title=action.text.split(/[\r\n]+/u).map(line=>line.trim()).find(Boolean)!.slice(0,200);
        return {text:words.draft+'\n'+action.project+' '+title};
      }
      const issue=await this.issues.create(actor,projectId,{title:action.title,description:action.description});
      return 'hiddenBySecurity' in issue ? {text:words.done+' '+issue.key} : this.issueReply(words.done,issue);
    }
    const issue=await this.reader.find(actor,{key:action.key},tx.client);
    if (action.kind==='comment') await this.activity.addComment(actor,{id:issue.id},{body:action.body});
    if (action.kind==='assign') await this.issues.update(actor,{id:issue.id},{assigneeId:action.assigneeId==='me'?actor.id:action.assigneeId});
    if (action.kind==='transition') {
      if (idSchema.safeParse(action.statusId).success) await this.transitions.transition(issue,action.statusId,actor);
      else if (await this.transitions.transitionNamed(issue,action.statusId,actor)!=='applied') throw chatMissing();
    }
    return this.issueReply(action.kind==='view'?issue.key+' · '+issue.title:words.done,issue);
  }

  private issueReply(text:string,issue:{key:string;title:string}):ChatReply {
    return {text,issue:{key:issue.key,title:issue.title,url:taskcupIssueUrl(issue.key)}};
  }

  async preview(origin:ChatOrigin,url:string):Promise<ChatReply|null> {
    const key=taskcupIssueKey(url);
    if (!key) return null;
    // A preview shared with the channel may be shown to people who join after posting.
    if (!origin.personal) return {text:chatCopy(origin.language).open};
    const actor=await this.directory.linkedActor(origin);
    if (!actor) return null;
    try {
      const issue=await this.reader.find(actor,{key});
      return this.issueReply(issue.key+' · '+issue.title,issue);
    } catch (error) {
      if (error instanceof ApiError && error.getStatus()===404) return null;
      throw error;
    }
  }
}
