import {
  Controller, Get, Header, HttpCode, Inject, Module, Post, Put, Req, StreamableFile,
} from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import {
  idSchema, pageResultSchema, pageSchema, siteBackupEncryptedMagic, siteBackupRequestSchema, siteBackupScheduleInputSchema,
  siteBackupScheduleSchema, siteBackupSchema, siteMaintenanceSchema, siteMaintenanceSettingsSchema,
} from '@taskcup/shared';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { parse, Public, Require, UnscopedParams, type ActorRequest } from '../../core';
import { FixedReadQuota } from '../../core/api-admission';
import { ApiAdditionalResponse, ApiBody, ApiMediaType, ApiParam, ApiQuery, ApiResponse } from '../../core/api-schema';
import { resourceNotFound } from '../../core/errors';
import { featureModule as MailModule } from '../mail';
import { SiteBackups } from './backups';
import { MaintenanceGuard } from './maintenance';
import { ProjectTransferModule } from './project-transfer';
import { SiteRestoreController, SiteRestores } from './restore';
import { SiteExportNotices } from './notices';

const empty = z.object({}).strict();
const encryptedMagic = Buffer.from(siteBackupEncryptedMagic);

@Controller('admin/site-export')
@Require('site-export.view')
class SiteBackupsController {
  constructor(@Inject(SiteBackups) private readonly backups: SiteBackups) {}

  @Get('backups') @Header('Cache-Control','no-store') @ApiResponse(pageResultSchema(siteBackupSchema))
  list(@ApiQuery(pageSchema) query: unknown) {
    return this.backups.list(parse(pageSchema,query));
  }

  @Get('backups/:backupId') @Header('Cache-Control','no-store') @UnscopedParams('backupId') @ApiResponse(siteBackupSchema)
  get(@ApiParam('backupId',idSchema) id: string,@ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.backups.get(parse(idSchema,id));
  }

  @Get('backups/:backupId/archive') @Require('site-export.download') @UnscopedParams('backupId')
  @FixedReadQuota('One encrypted site backup')
  @Header('Cache-Control','no-store')
  @ApiMediaType('application/octet-stream') @ApiResponse(z.string().describe('Authenticated Taskcup backup archive'))
  async archive(@Req() req: ActorRequest,@ApiParam('backupId',idSchema) id: string,@ApiQuery(empty) query: unknown) {
    parse(empty,query);
    const backup = await this.backups.get(parse(idSchema,id));
    if (backup.state !== 'ready' || !backup.encrypted || !process.env.SITE_BACKUP_DIR) throw resourceNotFound();
    const name = backup.id + (backup.format==='native' ? '.tar.gz' : '.xml.gz');
    const file = await open(join(process.env.SITE_BACKUP_DIR,name),constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code==='ENOENT' || error.code==='ELOOP') throw resourceNotFound();
        throw error;
      });
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size!==backup.sizeBytes) throw resourceNotFound();
      const marker = Buffer.alloc(encryptedMagic.length);
      await file.read(marker,0,marker.length,0);
      if (!marker.equals(encryptedMagic)) throw resourceNotFound();
      await this.backups.auditDownload(req,backup.id);
      return new StreamableFile(file.createReadStream(),{type:'application/octet-stream',
        disposition:'attachment; filename="taskcup-'+name+'"',length:info.size});
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  @Post('backups') @Require('site-export.manage') @HttpCode(202) @ApiResponse(siteBackupSchema) @ApiAdditionalResponse(409)
  create(@Req() req: ActorRequest,@ApiBody(siteBackupRequestSchema) body: unknown,@ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.backups.create(req.actor,parse(siteBackupRequestSchema,body).format);
  }

  @Get('schedule') @Header('Cache-Control','no-store') @ApiResponse(siteBackupScheduleSchema)
  schedule(@ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.backups.schedule();
  }

  @Put('schedule') @Require('site-export.manage') @ApiResponse(siteBackupScheduleSchema) @ApiAdditionalResponse(409)
  configureSchedule(@Req() req: ActorRequest,@ApiBody(siteBackupScheduleInputSchema) body: unknown,@ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.backups.configureSchedule(req.actor,parse(siteBackupScheduleInputSchema,body));
  }

  @Get('maintenance') @Header('Cache-Control','no-store') @ApiResponse(siteMaintenanceSettingsSchema)
  maintenance(@ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.backups.maintenance();
  }

  @Put('maintenance') @Require('site-export.manage') @ApiResponse(siteMaintenanceSettingsSchema) @ApiAdditionalResponse(409)
  configureMaintenance(@Req() req: ActorRequest,@ApiBody(siteMaintenanceSettingsSchema) body: unknown,@ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.backups.configureMaintenance(req.actor,parse(siteMaintenanceSettingsSchema,body));
  }
}

@Controller('site-maintenance')
class SiteMaintenanceController {
  constructor(@Inject(SiteBackups) private readonly backups: SiteBackups) {}

  @Get() @Public({anonymous:true}) @Header('Cache-Control','no-store') @ApiResponse(siteMaintenanceSchema)
  async status(@ApiQuery(empty) query: unknown) {
    parse(empty,query);
    const {enabled,message} = await this.backups.maintenance();
    return {enabled,message:enabled ? message : ''};
  }
}

@Module({
  imports:[MailModule,ProjectTransferModule],
  controllers:[SiteBackupsController,SiteMaintenanceController,SiteRestoreController],
  providers:[SiteBackups,SiteExportNotices,SiteRestores,{provide:APP_GUARD,useClass:MaintenanceGuard}],
})
export class featureModule {}
