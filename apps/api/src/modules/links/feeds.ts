import {
  Controller, Delete, Get, Header, HttpCode, Inject, Injectable, Post, Req, Res, StreamableFile, UseFilters,
} from '@nestjs/common';
import {type AppLocale,
  idSchema, linksFeedCreateSchema, linksFeedCreatedSchema, linksFeedKeyQuerySchema, linksFeedListSchema, linksFeedPageSchema,
  type Actor, type LinksFeed, type LinksFeedCreate, type LinksFeedCreated, type LinksFeedList, type QueryColumn,
} from '@taskcup/shared';
import type {Response} from 'express';
import {randomBytes} from 'node:crypto';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {AccessService, ApiError, Database, parse, Require, SessionOnly, SignedPublic, UnscopedParams, tokenHash, type ActorRequest} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiMediaType, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {queryPage} from '../../core/pagination';
import {admittedAccount} from '../../core/selectable-people';
import {requireSiteFeature, siteFeatureEnabled} from '../../core/site-settings';
import {ClientSignal, QueryBusyFilter, SavedFilters} from '../query';
import {LinkedCalendar} from './calendar';
import {ExternalLinkErrors} from './controllers';
import {LinkedSheets} from './sheets';

type Connection = Pick<PoolClient, 'query'>;
type Kind = LinksFeed['kind'];
type FeedRow = {
  id: string; name: string; createdAt: Date; kind: Kind; projectId: string | null; q: string | null;
  pastDays: number | null; futureDays: number | null; filterId: string | null; columns: QueryColumn[] | null;
};
const selection = `f.id,f.kind,f.name,f.created_at AS "createdAt",f.project_id AS "projectId",f.q,
  f.past_days AS "pastDays",f.future_days AS "futureDays",f.filter_id AS "filterId",f.columns`;
const emptyQuery = z.object({}).strict();
const missing = () => new ApiError(404, 'NOT_FOUND', 'Resource not found');
const downloadPaths: Record<Kind, string> = {calendar: '/api/links/calendar.ics', spreadsheet: '/api/links/spreadsheet.csv'};

function view(row: FeedRow): LinksFeed {
  const {id, kind, name} = row;
  const createdAt = row.createdAt.toISOString();
  if (kind === 'calendar') return {
    id, kind, name, createdAt, projectId: row.projectId!, pastDays: row.pastDays!, futureDays: row.futureDays!,
  };
  return {id, kind, name, createdAt, q: row.q ?? undefined, filterId: row.filterId ?? undefined, columns: row.columns ?? undefined};
}

@Injectable()
export class LinkedFeeds {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(LinkedCalendar) private readonly calendar: LinkedCalendar,
    @Inject(SavedFilters) private readonly filters: SavedFilters,
  ) {}

  async list(actor: Actor, page: LinksFeedList) {
    const values: unknown[] = [actor.id];
    const conditions = ['f.owner_id=$1'];
    if (page.kind) conditions.push('f.kind=$' + values.push(page.kind));
    if (page.projectId) conditions.push('f.project_id=$' + values.push(page.projectId));
    const result = await queryPage<FeedRow>(this.db, {
      sql: `SELECT ${selection} FROM link_feed_subscriptions f WHERE ${conditions.join(' AND ')}`, values,
      cursorContext: JSON.stringify(['links.feeds', ...values]),
    }, page, {keys: [{column: 'createdAt', direction: 'desc'}], id: {column: 'id', direction: 'desc'}});
    return {...result, items: result.items.map(view)};
  }

  async create(actor: Actor, input: LinksFeedCreate): Promise<LinksFeedCreated> {
    const key = randomBytes(32).toString('base64url');
    const created = await this.db.transaction(async ({client, publish}) => {
      await this.access.lockPermissionChanges(client, 'shared');
      await requireSiteFeature(client, 'links');
      const {rowCount} = await client.query(`SELECT FROM users u WHERE u.id=$1 AND ${admittedAccount('u')}
        AND NOT u.service_account AND sso_personal_tokens_allowed(u.id)`, [actor.id]);
      if (!rowCount) throw new ApiError(403, 'FORBIDDEN', 'You cannot issue personal feed credentials');
      if (input.kind === 'calendar') await this.calendar.requireProject(client, actor, input.projectId);
      else if (input.filterId) await this.filters.find(actor, input.filterId, client, 'share');
      const settings = input.kind === 'calendar'
        ? [input.projectId, input.pastDays, input.futureDays, null, null, null]
        : [null, null, null, input.q ?? null, input.filterId ?? null, input.columns ?? null];
      const {rows: [row]} = await client.query<FeedRow>(`INSERT INTO link_feed_subscriptions AS f
        (owner_id,kind,name,token_hash,project_id,past_days,future_days,q,filter_id,columns)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING ${selection}`,
        [actor.id, input.kind, input.name, tokenHash(key), ...settings]);
      const {id, projectId} = row!;
      publish({type: 'links.feed.changed', payload: {actorId: actor.id, feedId: id, operation: 'created'}});
      return {id, projectId, feed: view(row!)};
    });
    return {feed: created.feed, path: downloadPaths[input.kind] + '?key=' + key};
  }

  revoke(actor: Actor, id: string) {
    return this.db.transaction(async ({client, publish}) => {
      const {rows: [row]} = await client.query<{id: string; projectId: string | null}>(`DELETE FROM link_feed_subscriptions
        WHERE owner_id=$1 AND id=$2 RETURNING id,project_id AS "projectId"`, [actor.id, id]);
      if (!row) throw missing();
      publish({type: 'links.feed.changed', payload: {actorId: actor.id, feedId: id, operation: 'deleted'}});
      return row;
    });
  }

  async active(key: string, kind: Kind, client: Connection = this.db.pool) {
    const {rows: [row]} = await client.query<FeedRow & {ownerId: string; sysadmin: boolean; guest: boolean; language: AppLocale}>(
      `SELECT ${selection},u.id AS "ownerId",u.sysadmin,localization_user_language(coalesce(u.language_preference,u.language),u.language_inherited) AS language,
        EXISTS(SELECT FROM policy_guests g WHERE g.user_id=u.id) AS guest
       FROM link_feed_subscriptions f JOIN users u ON u.id=f.owner_id
       WHERE f.token_hash=$1 AND f.kind=$2 AND ${admittedAccount('u')}
         AND NOT u.service_account AND sso_personal_tokens_allowed(u.id)`, [tokenHash(key), kind]);
    if (!row || !await siteFeatureEnabled(client, 'links')) throw missing();
    const actor: Actor = {id: row.ownerId, sysadmin: row.sysadmin, guest: row.guest, sessionId: '', language: row.language};
    return {feed: view(row), actor};
  }
}

@Controller('links/feeds')
@Require('links.feeds.manage')
@SessionOnly()
@UseFilters(ExternalLinkErrors, QueryBusyFilter)
export class PersonalFeedController {
  constructor(@Inject(LinkedFeeds) private readonly feeds: LinkedFeeds, @Inject(LinkedSheets) private readonly sheets: LinkedSheets) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiResponse(linksFeedPageSchema)
  list(@Req() req: ActorRequest, @ApiQuery(linksFeedListSchema) query: unknown) {
    return this.feeds.list(req.actor, parse(linksFeedListSchema, query));
  }

  @Post()
  @Header('Cache-Control', 'no-store')
  @ApiResponse(linksFeedCreatedSchema)
  async create(@Req() req: ActorRequest, @ApiQuery(emptyQuery) query: unknown, @ApiBody(linksFeedCreateSchema) body: unknown,
    @ClientSignal() signal: AbortSignal) {
    parse(emptyQuery, query);
    const input = parse(linksFeedCreateSchema, body);
    if (input.kind === 'spreadsheet') await this.sheets.validate(req.actor, input, signal);
    return this.feeds.create(req.actor, input);
  }

  @Delete(':feedId')
  @HttpCode(204)
  @UnscopedParams('feedId')
  async revoke(@Req() req: ActorRequest, @ApiParam('feedId', idSchema) id: string, @ApiQuery(emptyQuery) query: unknown) {
    parse(emptyQuery, query);
    await this.feeds.revoke(req.actor, parse(idSchema, id));
  }
}

@Controller('links')
@SignedPublic()
@UseFilters(ExternalLinkErrors, QueryBusyFilter)
export class FeedDownloadController {
  constructor(
    @Inject(LinkedFeeds) private readonly feeds: LinkedFeeds,
    @Inject(LinkedCalendar) private readonly calendar: LinkedCalendar,
    @Inject(LinkedSheets) private readonly sheets: LinkedSheets,
    @Inject(Database) private readonly db: Database,
  ) {}

  @Get('calendar.ics')
  @Header('Cache-Control', 'no-store')
  @ApiMediaType('text/calendar')
  @ApiResponse(z.string())
  @ApiAdditionalResponse(400, 404, 422, 429)
  async downloadCalendar(@ApiQuery(linksFeedKeyQuerySchema) query: unknown, @ClientSignal() signal: AbortSignal) {
    const {key} = parse(linksFeedKeyQuerySchema, query);
    const {feed, actor} = await this.feeds.active(key, 'calendar');
    if (feed.kind !== 'calendar') throw missing();
    const text = await this.calendar.download(actor, feed, async client => (await this.feeds.active(key, 'calendar', client)).actor, signal);
    const current = await this.feeds.active(key, 'calendar');
    await this.calendar.requireProject(this.db.pool, current.actor, feed.projectId);
    return new StreamableFile(Buffer.from(text, 'utf8'), {type: 'text/calendar; charset=utf-8'});
  }

  @Get('spreadsheet.csv')
  @Header('Cache-Control', 'no-store')
  @ApiMediaType('text/csv')
  @ApiResponse(z.string())
  @ApiAdditionalResponse(400, 403, 404, 422, 429)
  async downloadSheet(@ApiQuery(linksFeedKeyQuerySchema) query: unknown, @ClientSignal() signal: AbortSignal,
    @Res({passthrough: true}) res: Response) {
    const {key} = parse(linksFeedKeyQuerySchema, query);
    const {feed, actor} = await this.feeds.active(key, 'spreadsheet');
    if (feed.kind !== 'spreadsheet') throw missing();
    const {file, scope} = await this.sheets.download(actor, feed, async client => (await this.feeds.active(key, 'spreadsheet', client)).actor,
      async () => (await this.feeds.active(key, 'spreadsheet')).actor, signal);
    res.setHeader('X-Taskcup-Export-Scope', scope);
    return file;
  }
}
