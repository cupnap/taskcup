import {Inject,Injectable,type OnModuleDestroy,type OnModuleInit} from '@nestjs/common';
import {chatIssueEventSchema,defaultNotificationPreferences,type DeliveredEvent,type NotificationPreferences} from '@taskcup/shared';
import {AccessService,ApiError,Database,EventBus,wakeWorkOnCommit,type Transaction} from '../../core';
import {bulkNotificationDeliveries,isNotificationEvent,notificationTargets} from '../notifications';
import {QueryService} from '../query';
import {chatDeliveryWork} from './delivery-queue';
import {ChatDirectory} from './directory';

type NotificationEvent=Parameters<typeof notificationTargets>[2];

@Injectable()
export class ChatEnqueue implements OnModuleInit,OnModuleDestroy {
  private unsubscribe?:()=>void;
  constructor(@Inject(Database) private readonly db:Database,@Inject(EventBus) private readonly bus:EventBus,
    @Inject(AccessService) private readonly access:AccessService,@Inject(ChatDirectory) private readonly directory:ChatDirectory,
    @Inject(QueryService) private readonly queries:QueryService) {}

  onModuleInit() {
    this.unsubscribe=this.bus.subscribe((event,signal)=>this.enqueue(event,signal),{mode:'durable',name:'chat.enqueue'});
  }
  onModuleDestroy() { this.unsubscribe?.(); }

  async enqueue(event:DeliveredEvent,signal?:AbortSignal) {
    if (event.type==='chat.delivery.queued') {
      const {rowCount} = await this.db.pool.query(`UPDATE chat_deliveries SET available_at=clock_timestamp()
        WHERE id=$1 AND state='queued' AND available_at='infinity'`,[event.payload.id]);
      if (rowCount) this.db.wakeWork(chatDeliveryWork);
    } else if (event.type==='mfa.security.notice') {
      const {rowCount} = await this.db.pool.query(`INSERT INTO chat_deliveries(source_key,kind,conversation_id,link_id,owner_id,event_type)
        SELECT e.id||':'||l.id,'security',l.conversation_id,l.id,l.user_id,$3
        FROM outbox_events e JOIN chat_links l ON l.user_id=$2
        JOIN users u ON u.id=l.user_id AND u.active AND NOT u.service_account
        JOIN chat_installations i ON i.id=l.installation_id
        WHERE e.id=$1 AND l.security_alerts AND l.security_alerts_at<=e.created_at
          AND i.tenant_id IS NOT NULL AND i.disabled_at IS NULL
          AND (i.connected_at IS NULL OR e.created_at>=i.connected_at) FOR SHARE OF i
        ON CONFLICT(source_key) DO NOTHING`,[event.id,event.payload.userId,event.payload.kind]);
      if (rowCount) this.db.wakeWork(chatDeliveryWork);
    } else if (event.type==='bulk.completed') {
      if (!event.payload.notify || !(await this.db.pool.query(`
        SELECT FROM chat_installations WHERE tenant_id IS NOT NULL AND disabled_at IS NULL LIMIT 1`,
      )).rowCount) return;
      for (const delivery of await bulkNotificationDeliveries(this.db.pool,event))
        await this.notifications(delivery.event,event.id,signal);
    } else if (isNotificationEvent(event)) await this.notifications(event,event.id,signal);
  }

  private notifications(event:NotificationEvent,anchorId:string,signal?:AbortSignal) {
    return this.db.transaction(async tx=>{
      signal?.throwIfAborted();
      if ('commentId' in event.payload) await this.access.lockPermissionChanges(tx.client,'shared');
      await this.personal(tx,event,anchorId);
      if (event.type === 'issue.commented') {
        const {commentId,issueId,commentAccess} = event.payload;
        if (commentAccess || !(await tx.client.query(`SELECT FROM issue_comments
          WHERE id=$1 AND issue_id=$2 AND visibility_kind='public'`,[commentId,issueId])).rowCount) return;
      }
      if ('issueId' in event.payload && chatIssueEventSchema.safeParse(event.type).success)
        await this.channels(tx,event.id,anchorId,event.type,event.payload.projectId,event.payload.issueId,signal);
      signal?.throwIfAborted();
    });
  }

  private async personal(tx:Transaction,event:NotificationEvent,anchorId:string) {
    const {client}=tx;
    if (!(await client.query('SELECT 1 FROM chat_links WHERE notifications LIMIT 1')).rowCount) return;
    const targets=await notificationTargets(client,this.access,event);
    if (!targets?.visible.length) return;
    const {rows}=await client.query<{id:string;user_id:string;conversation_id:string;preferences:Partial<NotificationPreferences>|null}>(`
      SELECT l.id,l.user_id,l.conversation_id,n.preferences
      FROM chat_links l LEFT JOIN notification_state n ON n.user_id=l.user_id
      JOIN outbox_events e ON e.id=$2 AND e.created_at>=l.notifications_at
      WHERE l.notifications AND l.user_id=ANY($1::uuid[])`,[targets.visible,anchorId]);
    const eligible=rows.filter(({user_id,preferences})=>{
      if (user_id===targets.actorId && (preferences?.muteOwnActions??defaultNotificationPreferences.muteOwnActions)) return false;
      return targets.changes.some(({kind})=>targets.recipients.get(user_id)?.has(kind) &&
        (preferences?.events?.[kind]??defaultNotificationPreferences.events[kind]));
    });
    if (!eligible.length) return;
    const {rowCount} = await client.query(`INSERT INTO chat_deliveries(source_key,kind,conversation_id,link_id,owner_id,project_id,issue_id,event_type)
      SELECT $6::text||':'||r.id,'personal',r.conversation_id,r.id,r.user_id,$2,$3,$4
      FROM jsonb_to_recordset($5::jsonb) r(id uuid,user_id uuid,conversation_id uuid)
      JOIN chat_links l ON l.id=r.id JOIN chat_installations i ON i.id=l.installation_id
      JOIN outbox_events e ON e.id=$1
      WHERE i.tenant_id IS NOT NULL AND i.disabled_at IS NULL
        AND (i.connected_at IS NULL OR e.created_at>=i.connected_at) FOR SHARE OF i
      ON CONFLICT(source_key) DO NOTHING`,[anchorId,targets.projectId,targets.issueId??null,event.type,JSON.stringify(eligible),event.id]);
    if (rowCount) wakeWorkOnCommit(client,chatDeliveryWork);
  }

  private async channels(tx:Transaction,eventId:string,anchorId:string,eventType:string,projectId:string,issueId:string,signal?:AbortSignal) {
    const {client}=tx;
    const {rows}=await client.query<{id:string;owner_id:string;conversation_id:string;query:string}>(`
      SELECT s.id,s.owner_id,s.conversation_id,s.query FROM chat_subscriptions s
      JOIN outbox_events e ON e.id=$3 AND e.created_at>=s.created_at
      WHERE s.project_id=$1 AND $2=ANY(s.events) ORDER BY s.id`,[projectId,eventType,anchorId]);
    for (const row of rows) {
      signal?.throwIfAborted();
      const owner=await this.directory.actor(row.owner_id,client);
      if (!owner || !await this.access.can(owner,'chat.manage',{projectId},client)) continue;
      if (row.query) {
        try {
          if (!(await this.queries.matchingIssues(client,owner,row.query,[projectId],issueId,1)).length) continue;
        } catch (error) {
          if (error instanceof ApiError && error.getStatus()===400) continue;
          throw error;
        }
      }
      const {rowCount} = await client.query(`INSERT INTO chat_deliveries(source_key,kind,conversation_id,subscription_id,project_id,issue_id,event_type)
        SELECT $5::text||':'||s.id,'channel',s.conversation_id,s.id,s.project_id,$3,$4
        FROM chat_subscriptions s JOIN chat_conversations c ON c.id=s.conversation_id
        JOIN chat_installations i ON i.id=c.installation_id JOIN outbox_events e ON e.id=$1
        WHERE s.id=$2 AND i.tenant_id IS NOT NULL AND i.disabled_at IS NULL
          AND (i.connected_at IS NULL OR e.created_at>=i.connected_at) FOR SHARE OF i
        ON CONFLICT(source_key) DO NOTHING`,[anchorId,row.id,issueId,eventType,eventId]);
      if (rowCount) wakeWorkOnCommit(client,chatDeliveryWork);
    }
  }
}
