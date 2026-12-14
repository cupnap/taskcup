import './delivery-backfill';
import {MailNotices} from './notices';
import { Controller, Delete, Get, HttpCode, Inject, Module, Post, Put, Req, UseInterceptors } from '@nestjs/common';
import { NoFilesInterceptor } from '@nestjs/platform-express';
import { idSchema, mailPreferencesSchema, mailSmtpSchema, mailSmtpViewSchema, mailTestSchema, mailTestStatusSchema, mailVerificationCodeSchema } from '@taskcup/shared';
import { z } from 'zod';
import { ApiError, parse, Require, resourceNotFound, SessionOnly, SignedPublic, UnscopedParams, type ActorRequest } from '../../core';
import { ApiBody, ApiParam, ApiQuery, ApiResponse } from '../../core/api-schema';
import { SecretsModule } from '../secrets';
import { featureModule as IssuesModule } from '../issues';
import { ProjectsModule } from '../projects';
import { MailQueueController } from './queue';
import {MailQueueLimitsController} from './queue-limits';
import { MailEnqueue } from './enqueue';
import { MailHandlersController } from './incoming/controller';
import { MailHandlers } from './incoming/settings';
import { IncomingMessages } from './incoming/messages';
import { MailPoller } from './incoming/poller';
import { MailInboxRetention } from './incoming/retention';
import { MailRetention } from './retention';
import { MailSettings } from './settings';
import { MailTemplates, MailTemplatesController, ProjectMailTemplatesController } from './templates';
import { verifyMailToken } from './tokens';
import { MailWorker } from './worker';
import { MailVerification } from './verification';
import { AdminVerificationController, SecurityMailController } from './security-controller';
import { MailSecurity } from './security';
import './queue-backfill';

const empty = z.object({}).strict();
const smtpResponse = z.object({settings: mailSmtpViewSchema.nullable()});
const testResponse = z.object({id: idSchema, status: mailTestStatusSchema});
const oneClick = z.object({'List-Unsubscribe': z.literal('One-Click')}).strict();

@Require('mail.admin')
@Controller('admin/mail/smtp')
class MailAdminController {
  constructor(@Inject(MailSettings) private readonly settings: MailSettings) {}

  @Get()
  @ApiResponse(smtpResponse)
  get(@ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.settings.smtp();
  }

  @Put()
  @ApiResponse(smtpResponse)
  configure(@ApiQuery(empty) query: unknown, @ApiBody(mailSmtpSchema) body: unknown) {
    parse(empty, query);
    return this.settings.configure(parse(mailSmtpSchema, body));
  }

  @Delete()
  @HttpCode(204)
  disable(@ApiQuery(empty) query: unknown, @ApiBody(empty) body: unknown) {
    parse(empty, query);
    parse(empty, body ?? {});
    return this.settings.disable();
  }

  @Post('test')
  @HttpCode(202)
  @ApiResponse(testResponse)
  test(@Req() req: ActorRequest, @ApiQuery(empty) query: unknown, @ApiBody(mailTestSchema) body: unknown) {
    parse(empty, query);
    return this.settings.requestTest(req.actor, parse(mailTestSchema, body).to);
  }

  @Get('test/:mailTestId')
  @UnscopedParams('mailTestId')
  @ApiResponse(testResponse)
  status(@ApiParam('mailTestId', idSchema) id: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.settings.testStatus(parse(idSchema, id));
  }
}

@Controller('mail')
class MailProfileController {
  constructor(
    @Inject(MailSettings) private readonly settings: MailSettings,
    @Inject(MailVerification) private readonly verification: MailVerification,
    @Inject(MailNotices) private readonly notices: MailNotices,
  ) {}

  @Get('preferences')
  @Require('mail.use')
  @ApiResponse(mailPreferencesSchema)
  get(@Req() req: ActorRequest, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.settings.preferences(req.actor.id);
  }

  @Put('preferences')
  @Require('mail.use')
  @ApiResponse(mailPreferencesSchema)
  preferences(@Req() req: ActorRequest, @ApiQuery(empty) query: unknown, @ApiBody(mailPreferencesSchema) body: unknown) {
    parse(empty, query);
    return this.settings.savePreferences(req.actor.id, parse(mailPreferencesSchema, body));
  }

  @Get('status')
  @Require('mail.use')
  @ApiResponse(z.object({available: z.boolean()}))
  status(@ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.settings.available();
  }

  @Get('verification')
  @Require('mail.use')
  @ApiResponse(z.object({verified: z.boolean()}))
  verificationStatus(@Req() req: ActorRequest, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.verification.status(req.actor.id);
  }

  @Post('verification/request')
  @SessionOnly()
  @Require('mail.use')
  @HttpCode(202)
  @ApiResponse(z.object({status: z.literal('queued')}))
  verificationRequest(@Req() req: ActorRequest, @ApiBody(empty) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    parse(empty, body);
    return this.verification.request(req.actor.id);
  }

  @Post('verification/confirm')
  @SessionOnly()
  @Require('mail.use')
  @HttpCode(204)
  verificationConfirm(@Req() req: ActorRequest, @ApiBody(mailVerificationCodeSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.verification.confirm(req.actor.id, parse(mailVerificationCodeSchema, body).code);
  }

  @Post('unsubscribe/:mailToken')
  @SignedPublic()
  @UnscopedParams('mailToken')
  @HttpCode(204)
  @UseInterceptors(NoFilesInterceptor({limits: {fields: 1, fieldSize: 50, parts: 2}}))
  async unsubscribe(
    @ApiParam('mailToken', z.string().max(45)) token: string,
    @ApiBody(oneClick) body: unknown,
    @ApiQuery(empty) query: unknown,
  ) {
    parse(empty, query);
    parse(oneClick, body);
    const userId = verifyMailToken(token, 'unsubscribe', await this.settings.signingKey());
    if (!userId) throw new ApiError(404, 'NOT_FOUND', 'Unsubscribe link not found');
    await this.settings.unsubscribe(userId);
  }

  @Post('unsubscribe-notice/:mailToken')
  @SignedPublic()
  @UnscopedParams('mailToken')
  @HttpCode(204)
  @UseInterceptors(NoFilesInterceptor({limits: {fields: 1, fieldSize: 50, parts: 2}}))
  async unsubscribeNotice(@ApiParam('mailToken',z.string().max(45)) token:string,
    @ApiBody(oneClick) body:unknown, @ApiQuery(empty) query:unknown,
  ) {
    parse(empty,query);
    parse(oneClick,body);
    const deliveryId = verifyMailToken(token,'unsubscribe-notice',await this.settings.signingKey());
    if (!deliveryId) throw resourceNotFound();
    await this.notices.unsubscribe(deliveryId);
  }
}

@Module({
  imports: [SecretsModule, IssuesModule, ProjectsModule],
  controllers: [MailAdminController, MailProfileController, MailHandlersController, MailQueueController, MailQueueLimitsController, MailTemplatesController, ProjectMailTemplatesController,
    SecurityMailController, AdminVerificationController],
  providers: [
    MailSettings, MailTemplates, MailNotices, MailEnqueue, MailWorker, MailRetention, MailVerification, MailSecurity,
    MailHandlers, IncomingMessages, MailPoller, MailInboxRetention,
  ],
  exports: [MailSettings, MailVerification, MailNotices],
})
export class featureModule {}

export { MailSettings };
export {mailQueueLimits} from './queue-limits';
export { deliveryId, mailToken, messageId, verifyMailToken } from './tokens';
export { MailVerification, verifiedMailActor } from './verification';

export { requireTokenVerification } from './security';
export { prepareInvitationMail } from './security';
export { securityAttempt } from './security-attempts';

export {MailNotices,enqueueMailNotice,enqueueMailNotices,enqueueMailNoticeBatch} from './notices';
export {escapeMailHtml} from './messages';
