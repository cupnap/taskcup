import {Inject,Injectable,type OnModuleDestroy,type OnModuleInit} from '@nestjs/common';
import type {DeliveredEvent} from '@taskcup/shared';
import {Database,EventBus} from '../../core';
import {enqueueAttachmentScan} from './scan-queue';
import {writtenWhileDlpOn} from './settings';

// The outbox handler only queues the file. Reading and classifying happen in bounded slices
// of the scan queue, so a large upload never holds the event stream.
@Injectable()
export class AttachmentDlp implements OnModuleInit,OnModuleDestroy {
  private unsubscribe?:()=>void;

  constructor(@Inject(Database) private readonly db:Database,@Inject(EventBus) private readonly bus:EventBus) {}

  onModuleInit() {
    this.unsubscribe = this.bus.subscribe(event=>this.scan(event),{
      name:'security-detect.attachments',mode:'durable',types:['issue.attachment.added'],
    });
  }

  onModuleDestroy() { this.unsubscribe?.(); }

  // The file is scanned wherever its issue is now: a move or the trash before this event arrives does not skip it.
  // A file already deleted is still queued: the scan reads what storage keeps or records it as deleted.
  async scan(event:DeliveredEvent) {
    if (event.type!=='issue.attachment.added') return;
    const {attachmentId,actorId,issueId,projectId} = event.payload;
    await this.db.transaction(async ({client})=>{
      const {rows:[source]} = await client.query<{at:string;issue_id:string;project_id:string}>(`
        SELECT o.created_at::text AS at,coalesce(i.id,$3) AS issue_id,coalesce(i.project_id,$4) AS project_id
        FROM outbox_events o CROSS JOIN security_detect_settings s
        LEFT JOIN issue_attachments a ON a.id=$2 LEFT JOIN issues i ON i.id=a.issue_id
        WHERE o.id=$1 AND s.singleton AND s.enabled AND s.dlp_enabled
          AND ${writtenWhileDlpOn('o.created_at','s.dlp_off_from','s.dlp_on_from')}`,[event.id,attachmentId,issueId,projectId]);
      if (source) await enqueueAttachmentScan(client,{attachmentId,issueId:source.issue_id,projectId:source.project_id,
        actorId:actorId ?? null,sourceId:event.id,sourceAt:source.at});
    });
  }
}
