import { ApiBody, ApiQuery, ApiResponse } from '../../core/api-schema';
import {
  Controller, Get, HttpCode, Inject, Module, Param, Patch, Put, Req,
} from '@nestjs/common';
import { notificationListSchema, idSchema, notificationPreferencesSchema, notificationSchema, pageResultSchema } from '@taskcup/shared';
import { z } from 'zod';
import { parse, Require, UnscopedParams, type ActorRequest } from '../../core';
import {featureModule as PermissionDirectoryModule} from '../permission-directory';
import {ProjectsModule} from '../projects';
import {featureModule as IssuesModule} from '../issues';
import {
  NotificationSchemeAdministration, NotificationSchemeAssignment, NotificationSchemes, ProjectNotificationSchemes,
  RestNotificationSchemes, RestProjectNotificationScheme,
} from './schemes';
import { NotificationDelivery } from './delivery';
import { Notifications } from './notifications';
import { NotificationRetention } from './retention';
import {NotificationHelpersController} from './helpers';
import {NotificationCustomEventAdministration, NotificationCustomEvents, ProjectNotificationCustomEvents, WorkflowNotificationCustomEvents} from './custom-events';

const empty = z.object({}).strict();

@Controller('notifications')
@Require('notification.use')
class NotificationsController {
  constructor(@Inject(Notifications) private readonly notifications: Notifications) {}

  @Get()
  @ApiResponse(pageResultSchema(notificationSchema))
  list(@Req() req: ActorRequest, @ApiQuery(notificationListSchema) query: unknown) {
    return this.notifications.list(req.actor, query);
  }

  @Get('unread-count')
  unreadCount(@Req() req: ActorRequest, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.notifications.unreadCount(req.actor);
  }

  @Get('preferences')
  preferences(@Req() req: ActorRequest, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.notifications.preferences(req.actor);
  }

  @Put('preferences')
  savePreferences(@Req() req: ActorRequest, @ApiQuery(empty) query: unknown, @ApiBody(notificationPreferencesSchema) body: unknown) {
    parse(empty, query);
    return this.notifications.savePreferences(req.actor, parse(notificationPreferencesSchema, body));
  }

  @Patch('read-all')
  @HttpCode(204)
  readAll(@Req() req: ActorRequest, @ApiQuery(empty) query: unknown, @ApiBody(empty) body: unknown) {
    parse(empty, query);
    parse(empty, body === undefined ? {} : body);
    return this.notifications.read(req.actor);
  }

  @Patch(':notificationId/read')
  @UnscopedParams('notificationId')
  @HttpCode(204)
  readOne(
    @Req() req: ActorRequest, @Param('notificationId') id: string, @ApiQuery(empty) query: unknown, @ApiBody(empty) body: unknown,
  ) {
    parse(empty, query);
    parse(empty, body === undefined ? {} : body);
    return this.notifications.read(req.actor, parse(idSchema, id));
  }
}

@Module({
  imports: [PermissionDirectoryModule, ProjectsModule, IssuesModule],
  controllers: [NotificationsController, NotificationSchemeAdministration, NotificationSchemeAssignment, ProjectNotificationSchemes,
    NotificationCustomEventAdministration, ProjectNotificationCustomEvents, WorkflowNotificationCustomEvents, NotificationHelpersController,
    RestNotificationSchemes, RestProjectNotificationScheme],
  providers: [Notifications, NotificationDelivery, NotificationRetention, NotificationSchemes, NotificationCustomEvents],
})
export class featureModule {}

export { NotificationDelivery, NotificationRetention };
export { lockNotificationState, publishNotificationChange } from './delivery';

export {bulkNotificationDeliveries, isNotificationEvent, notificationCommentSql, notificationDeliveries, notificationGroupMs, notificationTargets, notificationTargetsBatch, readableNotificationWorklog, type NotificationDeliveryChange} from './targets';
export {notifyIntegrationAdmins} from './integration-notice';
export { notifyWebhookOwner } from './webhook-notice';
export { notifyExportOwner } from './export-notice';
