import {Inject,Injectable,type OnModuleDestroy,type OnModuleInit} from '@nestjs/common';
import type {DeliveredEvent} from '@taskcup/shared';
import {AccessService,Database,EventBus,wakeWorkOnCommit} from '../../core';
import {positiveInteger} from '../../core/outbox';
import {notificationDeliveries,notificationTargetsBatch} from '../notifications';
import {preferredPushKind,pushAccountJoins,pushAccountLive,siteOwnActionsMuted,type RecipientDevice} from './eligibility';
import {PushSettings} from './policy';

const types = [
  'issue.created','issue.updated','issue.commented','issue.comment.edited','issue.attachment.added','issue.attachment.deleted',
  'sprint.started','sprint.completed','releases.changed','issue-ops.bulk.created',
] as const satisfies readonly DeliveredEvent['type'][];

const chunkSize = 64;
export const pushDeliveryWork = 'push.delivery';

@Injectable()
export class PushEnqueue implements OnModuleInit,OnModuleDestroy {
  private unsubscribe?:()=>void;
  private readonly quota = positiveInteger('PUSH_OWNER_QUEUE_LIMIT',64);

  constructor(@Inject(Database) private readonly db:Database,@Inject(EventBus) private readonly bus:EventBus,
    @Inject(AccessService) private readonly access:AccessService,@Inject(PushSettings) private readonly settings:PushSettings) {}

  onModuleInit() {
    this.unsubscribe = this.bus.subscribe((event,signal) => this.enqueue(event,signal),
      {mode:'durable',name:'push.enqueue',types});
  }

  onModuleDestroy() { this.unsubscribe?.(); }

  async enqueue(event:DeliveredEvent,signal:AbortSignal) {
    const events = notificationDeliveries(event);
    if (!events.length) return;
    if (!(await this.db.pool.query('SELECT 1 FROM push_devices WHERE cardinality(kinds)>0 LIMIT 1')).rowCount) return;
    for (let start = 0; start < events.length; start += chunkSize) {
      await this.enqueueChunk(event.id,events.slice(start,start+chunkSize),signal);
    }
  }

  private async enqueueChunk(sourceId:string,events:ReturnType<typeof notificationDeliveries>,signal:AbortSignal) {
    await this.db.transaction(async ({client}) => {
      signal.throwIfAborted();
      const {maxAgeSeconds} = await this.settings.read(client);
      await this.access.lockPermissionChanges(client,'shared');
      const targets = await notificationTargetsBatch(client,this.access,events);
      const people = [...new Set([...targets.values()].flatMap(target => target.visible))];
      if (!people.length) return;
      const {rows} = await client.query<RecipientDevice>(`
        SELECT d.id,d.user_id AS "ownerId",d.kinds,n.preferences,${siteOwnActionsMuted} AS "siteMuted"
        FROM push_devices d ${pushAccountJoins}
        JOIN outbox_events e ON e.id=$1 AND d.created_at<=e.created_at
          AND e.created_at>statement_timestamp()-$3*interval '1 second'
        WHERE d.user_id=ANY($2::uuid[]) AND cardinality(d.kinds)>0 AND ${pushAccountLive}
        ORDER BY d.id`,[sourceId,people,maxAgeSeconds]);
      const devices = new Map<string,RecipientDevice[]>();
      for (const device of rows) {
        const current = devices.get(device.ownerId);
        if (current) current.push(device);
        else devices.set(device.ownerId,[device]);
      }
      const jobs = [...targets].flatMap(([eventId,target]) => target.visible.flatMap(ownerId =>
        (devices.get(ownerId)??[]).filter(device => preferredPushKind(target,device)).map(device => ({
          owner_id:ownerId,device_id:device.id,event_id:eventId,issue_id:target.issueId??null,
        }))));
      if (!jobs.length) return;
      const owners = [...new Set(jobs.map(job => job.owner_id))];
      await client.query(`INSERT INTO push_delivery_owners(owner_id)
        SELECT id FROM users WHERE id=ANY($1::uuid[]) ORDER BY id ON CONFLICT DO NOTHING`,[owners]);
      await client.query(`SELECT owner_id FROM push_delivery_owners WHERE owner_id=ANY($1::uuid[])
        ORDER BY owner_id FOR UPDATE`,[owners]);
      const {rowCount} = await client.query(`
        WITH quota AS MATERIALIZED (
          SELECT o.owner_id,$4-coalesce(count(d.id),0) AS remaining
          FROM push_delivery_owners o LEFT JOIN push_deliveries d ON d.owner_id=o.owner_id AND d.state='waiting'
          WHERE o.owner_id=ANY($2::uuid[]) GROUP BY o.owner_id
        ), submitted AS MATERIALIZED (
          SELECT * FROM jsonb_to_recordset($3::jsonb) job(owner_id uuid,device_id uuid,event_id uuid,issue_id uuid)
        ), active_devices AS MATERIALIZED (
          SELECT d.id FROM push_devices d WHERE d.id IN (SELECT device_id FROM submitted)
          ORDER BY d.id FOR KEY SHARE
        ), candidates AS (
          SELECT job.*,row_number() OVER(PARTITION BY job.owner_id ORDER BY job.event_id,job.device_id) AS turn
          FROM submitted job JOIN active_devices d ON d.id=job.device_id
          WHERE NOT EXISTS (SELECT 1 FROM push_deliveries known WHERE known.device_id=job.device_id AND known.event_id=job.event_id)
        ), queued AS (
          INSERT INTO push_deliveries(owner_id,device_id,source_id,event_id,issue_id,expires_at)
          SELECT c.owner_id,c.device_id,e.id,c.event_id,c.issue_id,e.created_at+$5*interval '1 second'
          FROM candidates c JOIN quota q USING(owner_id) JOIN outbox_events e ON e.id=$1
          WHERE c.turn<=q.remaining AND e.created_at+$5*interval '1 second'>statement_timestamp()
          ON CONFLICT(device_id,event_id) DO NOTHING
          RETURNING owner_id,available_at
        )
        UPDATE push_delivery_owners q SET ready_at=least(q.ready_at,next.ready_at)
        FROM (SELECT owner_id,min(available_at) AS ready_at FROM queued GROUP BY owner_id) next
        WHERE q.owner_id=next.owner_id`,
      [sourceId,owners,JSON.stringify(jobs),this.quota,maxAgeSeconds]);
      if (rowCount) wakeWorkOnCommit(client,pushDeliveryWork);
      signal.throwIfAborted();
    });
  }
}
