import {Inject,Injectable} from '@nestjs/common';
import {Database,type Transaction} from '../../core';
import {SecretStore} from '../secrets';
import type {Connection} from './directory';
import type {ChatOutboundContent} from './transport';

export const messageSecret=(id:string)=>({namespace:'chat.message',reference:id});
export const chatDeliveryWork = 'chat.delivery';

type PrivateMessage=ChatOutboundContent & {proofCode?:string};
type Job = {
  kind:'automation'|'reply';
  sourceKey:string;
  conversationId:string;
  ownerId?:string;
  linkId?:string;
  actorId?:string;
  ruleId?:string;
  ruleVersion?:number;
  projectId?:string;
  issueId?:string;
};

@Injectable()
export class ChatDeliveryQueue {
  constructor(@Inject(Database) private readonly db:Database,@Inject(SecretStore) private readonly secrets:SecretStore) {}

  async add(tx:Transaction,job:Job,message:PrivateMessage) {
    const {rows:[row]}=await tx.client.query<{id:string}>(`
      INSERT INTO chat_deliveries(source_key,kind,conversation_id,owner_id,actor_id,rule_id,rule_version,project_id,issue_id,link_id,available_at)
      SELECT $1,$2,c.id,$4,$5,$6,$7,$8,$9,$10,'infinity'
      FROM chat_conversations c JOIN chat_installations i ON i.id=c.installation_id
      WHERE c.id=$3 AND i.tenant_id IS NOT NULL AND i.disabled_at IS NULL FOR SHARE OF i
      ON CONFLICT(source_key) DO NOTHING RETURNING id`,
    [job.sourceKey,job.kind,job.conversationId,job.ownerId,job.actorId,job.ruleId,job.ruleVersion,job.projectId,job.issueId,job.linkId]);
    if (!row) return;
    await this.secrets.put(tx.client,messageSecret(row.id),JSON.stringify(message));
    tx.publish({type:'chat.delivery.queued',payload:{id:row.id}});
  }

  async stored(id:string,client:Connection=this.db.pool) {
    const encoded=await this.secrets.read(client,messageSecret(id));
    return encoded ? JSON.parse(encoded) as PrivateMessage : null;
  }
}
