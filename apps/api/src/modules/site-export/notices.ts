import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { idSchema, localizationText, type Actor, type DeliveredEvent } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { AccessService, Database, EventBus } from '../../core';
import { enqueueMailNotice, escapeMailHtml, MailNotices } from '../mail';

const backup = {
  template:'site-export.backup-failed',
  source:"SELECT owner_id, NULL::uuid AS project_id FROM site_export_backups WHERE id=$1 AND state='failed'",
} as const;
const project = {
  template:'site-export.import-completed',
  source:"SELECT actor_id AS owner_id, project_id FROM site_export_project_imports WHERE id=$1 AND state='completed'",
} as const;
type Notice = typeof backup | typeof project;
type Connection = Pick<PoolClient,'query'>;

async function recipient(client: Connection, notice: Notice, id: string) {
  const {rows:[row]} = await client.query<{owner_id:string|null;project_id:string|null}>(notice.source,[id]);
  return row;
}

@Injectable()
export class SiteExportNotices implements OnModuleInit,OnModuleDestroy {
  private readonly cleanup: Array<()=>void> = [];
  constructor(@Inject(Database) private readonly db: Database,@Inject(EventBus) private readonly bus: EventBus,
    @Inject(AccessService) private readonly access: AccessService,@Inject(MailNotices) private readonly mail: MailNotices) {}

  onModuleInit() {
    for (const notice of [backup,project])
      this.cleanup.push(this.mail.register(notice.template,(actor,id,client)=>this.render(notice,actor,id,client)));
    this.cleanup.push(this.bus.subscribe(event=>this.enqueue(event),{name:'site-export.notices',mode:'durable'}));
  }

  onModuleDestroy() {
    for (const stop of this.cleanup.splice(0)) stop();
  }

  private async enqueue(event: DeliveredEvent) {
    if (event.type==='site-export.backup.changed' && event.payload.state==='failed')
      await this.queue(backup,event.payload.id);
    if (event.type==='site-export.project.imported')
      await this.queue(project,event.payload.jobId);
  }

  private async queue(notice: Notice, id: string) {
    const row = await recipient(this.db.pool,notice,id);
    if (row?.owner_id) await enqueueMailNotice(this.db.pool,notice.template,id,row.owner_id);
  }

  private async render(notice: Notice, actor: Actor, id: string, client: Connection) {
    if (!idSchema.safeParse(id).success) return;
    const row = await recipient(client,notice,id);
    if (!row || row.owner_id!==actor.id) return;
    if (row.project_id) {
      const scope = {projectId:row.project_id};
      if (!await this.access.can(actor,'project.view',scope,client,'read') ||
        !await this.access.can(actor,'site-export.project.manage',scope,client,'read')) return;
    } else if (!await this.access.can(actor,'site-export.view',{},client,'read')) return;
    const locale = actor.language ?? 'en';
    const key = 'notice.' + notice.template;
    return {
      subject: localizationText(locale, key + '.subject')!,
      text: localizationText(locale, key + '.body')!,
      renderHtml: (text: string) => '<p>' + escapeMailHtml(text) + '</p>',
    };
  }
}
