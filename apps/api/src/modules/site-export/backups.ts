import { Inject, Injectable } from '@nestjs/common';
import {
  type Actor, type SiteBackup, type SiteBackupSchedule, type SiteMaintenanceSettings,
  type siteBackupScheduleInputSchema,
} from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { type input } from 'zod';
import { AccessService, ApiError, Database, type ActorRequest } from '../../core';
import { appendAudit, clientFamily } from '../../core/audit';
import { clientAddress } from '../../core/client-address';
import { resourceNotFound } from '../../core/errors';
import { queryPage } from '../../core/pagination';
import { requireLiveMutationToken } from '../../core/token-admission';
import { accountSessionProof } from '../sessions';
import { restoreBusy } from './restore';

const backupColumns = `id,format,source,state,created_at AS "createdAt",started_at AS "startedAt",
  finished_at AS "finishedAt",verified_at AS "verifiedAt",encrypted,size_bytes::float8 AS "sizeBytes",error_code AS "errorCode"`;
const scheduleColumns = `enabled,revision,format,interval_hours AS "intervalHours",retention_days AS "retentionDays",
  next_run_at AS "nextRunAt"`;

const stale = () => new ApiError(409,'SITE_EXPORT_STALE_SETTINGS','Settings changed. Reload the page and try again.');

@Injectable()
export class SiteBackups {
  constructor(@Inject(Database) private readonly db: Database, @Inject(AccessService) private readonly access: AccessService) {}

  list(page: {limit:number;cursor?:string}) {
    return queryPage<SiteBackup>(this.db,{sql:`SELECT ${backupColumns} FROM site_export_backups`},page,{
      keys:[{column:'createdAt',direction:'desc'}],id:{column:'id',direction:'desc'},
    });
  }

  async get(id: string) {
    const {rows:[backup]} = await this.db.pool.query<SiteBackup>(`SELECT ${backupColumns} FROM site_export_backups WHERE id=$1`,[id]);
    if (!backup) throw resourceNotFound();
    return backup;
  }

  async auditDownload(req: ActorRequest, id: string) {
    const {actor} = req;
    const ip = await clientAddress(req);
    await this.db.transaction(async ({client}) => {
      await this.requireOperator(client,actor,'site-export.download');
      await appendAudit(client,{id},{
        actorId:actor.id,via:actor.token ? (actor.token.serviceAccount ? 'service' : 'token') : 'session',
        credentialId:actor.token?.id ?? null,oauthClientId:actor.token?.oauthClientId,action:'site-export.download',
        projectId:null,objectId:id,ip,userAgent:clientFamily(req.get('user-agent')),
        details:{method:req.method,route:'/admin/site-export/backups/:backupId/archive'},
      });
    });
  }

  create(actor: Actor, format: SiteBackup['format']) {
    return this.db.transaction(async tx => {
      await tx.client.query('SELECT singleton FROM site_export_schedule WHERE singleton FOR UPDATE');
      await this.requireOperator(tx.client,actor);
      const {rows:[pending]} = await tx.client.query<{count:number}>(
        "SELECT count(*)::int AS count FROM site_export_backups WHERE state IN ('queued','running')",
      );
      if (pending!.count >= 4) throw new ApiError(409,'SITE_EXPORT_QUEUE_FULL','Wait for the pending backups to finish.');
      const {rows:[backup]} = await tx.client.query<SiteBackup>(
        `INSERT INTO site_export_backups(format,source,owner_id) VALUES($1,'manual',$2) RETURNING ${backupColumns}`,[format,actor.id],
      );
      tx.publish({type:'site-export.backup.changed',payload:{id:backup!.id,format,state:'queued'}});
      return backup!;
    });
  }

  async schedule() {
    const {rows:[settings]} = await this.db.pool.query<SiteBackupSchedule>(`SELECT ${scheduleColumns} FROM site_export_schedule WHERE singleton`);
    return settings!;
  }

  configureSchedule(actor: Actor, settings: input<typeof siteBackupScheduleInputSchema>) {
    return this.db.transaction(async tx => {
      await this.requireOperator(tx.client,actor);
      const {enabled,revision,intervalHours,retentionDays,format} = settings;
      const {rows:[saved]} = await tx.client.query<SiteBackupSchedule>(`
        UPDATE site_export_schedule SET enabled=$1, interval_hours=$3, retention_days=$4, format=$5, owner_id=$6,
          next_run_at=CASE WHEN NOT $1 THEN NULL WHEN enabled AND interval_hours=$3 THEN next_run_at
            ELSE clock_timestamp()+$3*interval '1 hour' END, revision=gen_random_uuid()
        WHERE singleton AND revision=$2 RETURNING ${scheduleColumns}`,[enabled,revision,intervalHours,retentionDays,format,actor.id]);
      if (!saved) throw stale();
      tx.publish({type:'site-export.schedule.changed',payload:{enabled,format}});
      return saved;
    });
  }

  async maintenance() {
    const {rows:[settings]} = await this.db.pool.query<SiteMaintenanceSettings>(
      'SELECT enabled,message,revision FROM site_export_maintenance WHERE singleton',
    );
    return settings!;
  }

  configureMaintenance(actor: Actor, settings: SiteMaintenanceSettings) {
    return this.db.transaction(async tx => {
      await this.requireOperator(tx.client,actor);
      const {enabled,message,revision} = settings;
      if (!enabled) {
        await tx.client.query('SELECT singleton FROM site_export_maintenance WHERE singleton FOR UPDATE');
        if ((await tx.client.query("SELECT 1 FROM site_export_restore_jobs WHERE state IN ('queued','running') LIMIT 1")).rowCount)
          throw restoreBusy();
      }
      const {rows:[saved]} = await tx.client.query<SiteMaintenanceSettings>(
        `UPDATE site_export_maintenance SET enabled=$1,message=$2,revision=gen_random_uuid()
         WHERE singleton AND revision=$3 RETURNING enabled,message,revision`,[enabled,message,revision],
      );
      if (!saved) throw stale();
      tx.publish({type:'site-export.maintenance.changed',payload:{enabled}});
      return saved;
    });
  }

  private async requireOperator(client: PoolClient, actor: Actor, action: 'site-export.manage'|'site-export.download' = 'site-export.manage') {
    if (actor.token) await requireLiveMutationToken(client,actor);
    else if (!await accountSessionProof(client,actor)) throw new ApiError(401,'UNAUTHENTICATED','Sign in required');
    if (!await this.access.can(actor,action,{},client,action==='site-export.manage' ? 'write' : 'read'))
      throw new ApiError(403,'FORBIDDEN','Permission denied');
    if (!actor.token) await this.access.requireAdminVerification(actor,{client,activity:false});
  }
}
