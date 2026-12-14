import {Inject,Injectable,type OnModuleDestroy,type OnModuleInit} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import {idSchema} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService,ApiError,Database,parse} from '../../core';
import {registerAutomationAction,type AutomationActionContext} from '../automation';
import {chatMissing} from './directory';
import {ChatDeliveryQueue} from './delivery-queue';

const configSchema=z.object({
  channelId:idSchema,
  message:z.string().trim().min(1).max(3000).regex(/^[^\0]*$/)
    .refine(message=>!message.includes('{{'),'Chat messages must use plain text without template expressions'),
}).strict();

@Injectable()
export class ChatAutomation implements OnModuleInit,OnModuleDestroy {
  private unregister?:()=>void;
  constructor(@Inject(AccessService) private readonly access:AccessService,@Inject(ChatDeliveryQueue) private readonly queue:ChatDeliveryQueue,
    @Inject(Database) private readonly db:Database) {}

  onModuleInit() {
    this.unregister=registerAutomationAction('chat.send',(context,config)=>this.send(context,config),config=>{parse(configSchema,config);},this.db);
  }
  onModuleDestroy() { this.unregister?.(); }

  private async send({projectId,issue,actor,owner,rule,tx}:AutomationActionContext,input:Readonly<Record<string,string>>) {
    const {channelId,message}=parse(configSchema,input);
    if (!projectId) throw new ApiError(422,'AUTOMATION_TARGET','Sending to chat requires a project context');
    await this.access.requireProject(owner,'chat.manage',projectId,tx.client);
    const destination=await tx.client.query(`SELECT 1 FROM chat_project_channels p
      JOIN chat_conversations c ON c.id=p.conversation_id JOIN chat_installations i ON i.id=c.installation_id
      WHERE p.project_id=$1 AND c.id=$2 AND c.external_user IS NULL AND i.tenant_id IS NOT NULL AND i.disabled_at IS NULL`,[projectId,channelId]);
    if (!destination.rowCount) throw chatMissing();
    await this.queue.add(tx,{
      kind:'automation',sourceKey:'automation:'+randomUUID(),conversationId:channelId,projectId,
      ownerId:owner.id,actorId:actor.id,ruleId:rule.id,ruleVersion:rule.version,issueId:issue?.id,
    },{text:message});
  }
}
