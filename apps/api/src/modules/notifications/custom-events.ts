import {Controller, Get, Inject, Injectable, Patch, Post} from '@nestjs/common';
import {
  idSchema, notificationCustomEventCreateSchema, notificationCustomEventPatchSchema, notificationCustomEventSchema,
  pageResultSchema, searchPageSchema, type NotificationCustomEvent,
} from '@taskcup/shared';
import {z} from 'zod';
import {ApiError, Database, Require, UnscopedParams, parse, resourceNotFound} from '../../core';
import {ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {byName, queryPage} from '../../core/pagination';

const empty = z.object({}).strict();
const columns = 'id,name,description,archived,version';
const nameConflict = () => new ApiError(409, 'CONFLICT', 'A notification event with this name already exists');

@Injectable()
export class NotificationCustomEvents {
  constructor(@Inject(Database) private readonly db: Database) {}

  list(input: unknown, activeOnly = false) {
    const page = parse(searchPageSchema, input);
    return queryPage<NotificationCustomEvent>(this.db, {
      sql: `SELECT ${columns} FROM notification_custom_events
         WHERE ($1::text IS NULL OR strpos(lower(name),lower($1))>0) AND (NOT $2 OR NOT archived)`,
      values: [page.q, activeOnly], cursorContext: JSON.stringify(['notification-custom-events', page.q, activeOnly]),
    }, page, byName);
  }

  create(input: unknown) {
    const {name, description} = parse(notificationCustomEventCreateSchema, input);
    return this.db.transaction(async tx => {
      const {rows:[event]} = await tx.client.query<NotificationCustomEvent>(
        `INSERT INTO notification_custom_events(name,description) VALUES($1,$2)
         ON CONFLICT(name) DO NOTHING RETURNING ${columns}`, [name,description],
      );
      if (!event) throw nameConflict();
      tx.publish({type:'notification.event.changed',payload:{eventId:event.id,operation:'created'}});
      return event;
    });
  }

  update(id: string, input: unknown) {
    const {name, description, archived, version} = parse(notificationCustomEventPatchSchema, input);
    return this.db.transaction(async tx => {
      const {rows:[current]} = await tx.client.query<NotificationCustomEvent>(
        `SELECT ${columns} FROM notification_custom_events WHERE id=$1 FOR UPDATE`, [id],
      );
      if (!current) throw resourceNotFound();
      if (current.version !== version) throw new ApiError(409, 'CONFLICT', 'Notification event has changed');
      const {rows:[event]} = await tx.client.query<NotificationCustomEvent>(
        `UPDATE notification_custom_events SET name=coalesce($2,name),description=coalesce($3,description),
           archived=coalesce($4,archived),version=version+1 WHERE id=$1 RETURNING ${columns}`,
        [id,name ?? null,description ?? null,archived ?? null],
      );
      const operation = event!.archived === current.archived ? 'updated' : event!.archived ? 'archived' : 'restored';
      tx.publish({type:'notification.event.changed',payload:{eventId:id,operation}});
      return event!;
    }).catch((error: unknown) => {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23505') throw nameConflict();
      throw error;
    });
  }
}

@Controller('notifications/custom-events')
@Require('notification.admin')
export class NotificationCustomEventAdministration {
  constructor(@Inject(NotificationCustomEvents) private readonly events: NotificationCustomEvents) {}

  @Get()
  @ApiResponse(pageResultSchema(notificationCustomEventSchema))
  list(@ApiQuery(searchPageSchema) query: unknown) { return this.events.list(query); }

  @Post()
  @ApiResponse(notificationCustomEventSchema)
  create(@ApiQuery(empty) query: unknown, @ApiBody(notificationCustomEventCreateSchema) body: unknown) {
    parse(empty, query);
    return this.events.create(body);
  }

  @Patch(':eventId')
  @UnscopedParams('eventId')
  @ApiResponse(notificationCustomEventSchema)
  update(@ApiParam('eventId', idSchema) id: string, @ApiQuery(empty) query: unknown, @ApiBody(notificationCustomEventPatchSchema) body: unknown) {
    parse(empty, query);
    return this.events.update(parse(idSchema, id), body);
  }
}

@Controller('projects/:projectId/notification-scheme/custom-events')
@Require('notification.manage', 'projectId')
export class ProjectNotificationCustomEvents {
  constructor(@Inject(NotificationCustomEvents) private readonly events: NotificationCustomEvents) {}

  @Get()
  @ApiResponse(pageResultSchema(notificationCustomEventSchema))
  list(@ApiQuery(searchPageSchema) query: unknown) { return this.events.list(query, true); }
}

@Controller('projects/:projectId/workflow/notification-events')
@Require('workflow.manage', 'projectId')
export class WorkflowNotificationCustomEvents {
  constructor(@Inject(NotificationCustomEvents) private readonly events: NotificationCustomEvents) {}

  @Get()
  @ApiResponse(pageResultSchema(notificationCustomEventSchema))
  list(@ApiQuery(searchPageSchema) query: unknown) { return this.events.list(query, true); }
}
