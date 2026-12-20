import {requireSiteFeature} from '../../core/site-settings';
import {Controller, Delete, Get, Header, HttpCode, Inject, Injectable, Param, Post, Put, Req, Res} from '@nestjs/common';
import {taskcupUnion,
  externalLinkRemovalSchema, idSchema, issueRemoteLinkDeleteQuerySchema, issueRemoteLinkInputSchema, issueRemoteLinkQuerySchema, issueRemoteLinkSchema,
  pageResultSchema, type Actor, type IssueRemoteLink,type IssueRemoteLinkInput, type IssueSummary,
} from '@taskcup/shared';
import type {Response} from 'express';
import {z} from 'zod';
import {AccessService, ApiError, Database, parse, Require, UnscopedParams, type ActorRequest, type Transaction} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {queryPage} from '../../core/pagination';
import {IssueScopeErrors, recordIssueChanges, registerIssueExtension} from '../issues';
import {readEntity} from './entity-read';
import {IssueExtras} from './service';

const edit = 'issue-extras.remote-links.edit';
const empty = z.object({}).strict();
const optionalVersion = externalLinkRemovalSchema.partial();
const remoteLinkPage = pageResultSchema(issueRemoteLinkSchema);
const missingLink = () => new ApiError(404, 'NOT_FOUND', 'Remote link not found');
const stale = () => new ApiError(409, 'CONFLICT', 'This link has changed. Reload it and try again');
const conflict = () => new ApiError(409, 'CONFLICT', 'A remote link with this global ID already exists on the issue');
type Operation = 'created' | 'updated' | 'deleted';
type LinkRow = {id: string; data: IssueRemoteLinkInput; global_id: string | null; createdAt?: string};
type LinkSelector = {id: string} | {globalId: string};
type EditOperation<T> = (tx: Transaction, issue: IssueSummary) => Promise<T>;
type LinkPresenter=(tx:Transaction,issue:IssueSummary,links:readonly IssueRemoteLink[])=>Promise<IssueRemoteLink[]>;
const presenters:LinkPresenter[]=[];
export function registerRemoteLinkPresenter(present:LinkPresenter) {presenters.push(present);}

registerIssueExtension({key: 'remoteLink', history: {labelKey: 'issue-extras.remoteLink'}});

const localView = ({id, data, global_id}: LinkRow) => ({...data, id, globalId: data.globalId === null ? null : global_id ?? undefined});
export async function presentRemoteLinks(tx:Transaction,issue:IssueSummary,links:IssueRemoteLink[]) {
  for (const present of presenters) links=await present(tx,issue,links);
  return links;
}
const whereLink = (selector: LinkSelector) => 'id' in selector ? 'id=$2' : 'global_id=$2';
const linkSelectorValue = (selector: LinkSelector) => 'id' in selector ? selector.id : selector.globalId;

@Injectable()
export class RemoteLinks {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(IssueExtras) private readonly issues: IssueExtras,
  ) {}

  collection(actor: Actor, key: string, query: unknown) {
    const {globalId, ...page} = parse(issueRemoteLinkQuerySchema, query);
    if (globalId) {
      if (query && typeof query === 'object' && ('cursor' in query || 'limit' in query))
        throw new ApiError(400, 'INVALID_INPUT', 'Pagination applies to the remote link collection');
      return this.detail(actor, key, {globalId});
    }
    return readEntity(this.db, async (tx) => {
      const issue = await this.issues.read(actor, key, tx.client);
      const result = await queryPage<LinkRow>(this.db, {
        sql: 'SELECT id,data,global_id,created_at AS "createdAt" FROM issue_remote_links WHERE issue_id=$1', values: [issue.id],
      }, page, {keys: [{column: 'createdAt'}], id: {column: 'id'}}, tx.client);
      return {...result, items:await presentRemoteLinks(tx,issue,result.items.map(localView))};
    });
  }

  detail(actor: Actor, key: string, selector: LinkSelector) {
    return readEntity(this.db, async (tx) => {
      const {client}=tx;
      const issue = await this.issues.read(actor, key, client);
      const {rows: [row]} = await client.query<LinkRow>(
        `SELECT id,data,global_id FROM issue_remote_links WHERE issue_id=$1 AND ${whereLink(selector)}`,
        [issue.id, linkSelectorValue(selector)],
      );
      if (!row) throw missingLink();
      return (await presentRemoteLinks(tx,issue,[localView(row)]))[0]!;
    });
  }

  private change<T>(actor: Actor, key: string, work: EditOperation<T>) {
    return this.issues.change(actor, key, edit, async (tx, issue) => {
      await this.access.requireProject(actor, 'link.manage', issue.projectId, tx.client, issue.id, 'write');
      return work(tx, issue);
    });
  }

  private async record(tx: Transaction, issue: IssueSummary, actor: Actor, linkId: string, operation: Operation, title: string) {
    await recordIssueChanges(tx, issue, actor.id, [{
      field: 'remoteLink', before: null, after: {operation, title},
    }]);
    tx.publish({
      type: 'issue-extras.remote-link.changed',
      payload: {projectId: issue.projectId, issueId: issue.id, linkId, operation},
    });
  }

  upsert(actor: Actor, key: string, input: IssueRemoteLinkInput | EditOperation<IssueRemoteLinkInput>) {
    return this.change(actor, key, async (tx, issue) => {
      const {client} = tx;
      await requireSiteFeature(client, 'links');
      const link = typeof input === 'function' ? await input(tx, issue) : input;
      const encoded = JSON.stringify(link);
      const globalId = link.globalId ?? null;
      const {rows: [existing]} = globalId === null ? {rows: []} : await client.query<{id: string; changed: boolean}>(
        `SELECT id,data IS DISTINCT FROM $3::jsonb AS changed
         FROM issue_remote_links WHERE issue_id=$1 AND global_id=$2`, [issue.id, globalId, encoded],
      );
      if (existing) {
        if (existing.changed) {
          await client.query('UPDATE issue_remote_links SET data=$2::jsonb,version=version+1 WHERE id=$1', [existing.id, encoded]);
          await this.record(tx, issue, actor, existing.id, 'updated', link.object.title);
        }
        return {status: 200, link: {...link, id: existing.id}};
      }
      const {rows: [usage]} = await client.query<{count: number}>(
        'SELECT count(*)::int AS count FROM issue_remote_links WHERE issue_id=$1', [issue.id],
      );
      if (usage!.count >= 100)
        throw new ApiError(409, 'ISSUE_REMOTE_LINK_LIMIT', 'An issue can have at most 100 remote links');
      const {rows: [created]} = await client.query<{id: string}>(
        'INSERT INTO issue_remote_links(issue_id,global_id,data) VALUES($1,$2,$3::jsonb) RETURNING id',
        [issue.id, globalId, encoded],
      );
      await this.record(tx, issue, actor, created!.id, 'created', link.object.title);
      return {status: 201, link: {...link, id: created!.id}};
    });
  }

  update(actor: Actor, key: string, id: string, link: IssueRemoteLinkInput, expectedVersion?: number) {
    const globalId = link.globalId ?? null;
    const encoded = JSON.stringify(link);
    return this.change(actor, key, async (tx, issue) => {
      const {client} = tx;
      const {rows: [existing]} = await client.query<{changed: boolean; version: number}>(
        `SELECT version,data IS DISTINCT FROM $3::jsonb AS changed FROM issue_remote_links WHERE issue_id=$1 AND id=$2`,
        [issue.id, id, encoded],
      );
      if (!existing) throw missingLink();
      if (expectedVersion !== undefined && existing.version !== expectedVersion) throw stale();
      if (!existing.changed) return;
      await requireSiteFeature(client, 'links');
      if (globalId !== null && (await client.query(
        'SELECT id FROM issue_remote_links WHERE issue_id=$1 AND global_id=$2 AND id<>$3', [issue.id, globalId, id],
      )).rowCount) throw conflict();
      await client.query('UPDATE issue_remote_links SET global_id=$2,data=$3::jsonb,version=version+1 WHERE id=$1', [id, globalId, encoded]);
      await this.record(tx, issue, actor, id, 'updated', link.object.title);
    });
  }

  remove(actor: Actor, key: string, selector: LinkSelector, expectedVersion?: number, recordedTitle = (title: string) => title) {
    return this.change(actor, key, async (tx, issue) => {
      const {client} = tx;
      const values = [issue.id, linkSelectorValue(selector)];
      const target = `issue_id=$1 AND ${whereLink(selector)}`;
      if (expectedVersion !== undefined) {
        const {rows:[current]} = await client.query<{version: number}>(
          'SELECT version FROM issue_remote_links WHERE ' + target, values);
        if (!current) throw missingLink();
        if (current.version !== expectedVersion) throw stale();
      }
      const {rows: [removed]} = await client.query<{id: string; title: string}>(
        `DELETE FROM issue_remote_links WHERE ${target} RETURNING id,data->'object'->>'title' AS title`, values,
      );
      if (!removed) throw missingLink();
      await this.record(tx, issue, actor, removed.id, 'deleted', recordedTitle(removed.title));
    });
  }
}

@Controller('issues/:issueKey/remote-links')
@Require('issue.view', 'issueKey')
@IssueScopeErrors()
export class RemoteLinksController {
  constructor(@Inject(RemoteLinks) private readonly links: RemoteLinks) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiResponse(taskcupUnion([remoteLinkPage, issueRemoteLinkSchema]))
  list(@Req() req: ActorRequest, @Param('issueKey') key: string, @ApiQuery(issueRemoteLinkQuerySchema) query: unknown) {
    return this.links.collection(req.actor, key, query);
  }

  @Get(':remoteLinkId')
  @UnscopedParams('remoteLinkId')
  @Header('Cache-Control', 'no-store')
  @ApiResponse(issueRemoteLinkSchema)
  detail(@Req() req: ActorRequest, @Param('issueKey') key: string,
    @ApiParam('remoteLinkId', idSchema) id: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.links.detail(req.actor, key, {id: parse(idSchema, id)});
  }

  @Post()
  @Require(edit, 'issueKey')
  @ApiAdditionalResponse(200, 409)
  @ApiResponse(issueRemoteLinkSchema)
  async upsert(@Req() req: ActorRequest, @Param('issueKey') key: string, @ApiQuery(empty) query: unknown,
    @ApiBody(issueRemoteLinkInputSchema) body: unknown, @Res({passthrough: true}) res: Response) {
    parse(empty, query);
    const {status, link} = await this.links.upsert(req.actor, key, parse(issueRemoteLinkInputSchema, body));
    res.status(status);
    return link;
  }

  @ApiAdditionalResponse(409)
  @Put(':remoteLinkId')
  @UnscopedParams('remoteLinkId')
  @Require(edit, 'issueKey')
  @HttpCode(204)
  replace(@Req() req: ActorRequest, @Param('issueKey') key: string,
    @ApiParam('remoteLinkId', idSchema) id: string, @ApiQuery(optionalVersion) query: unknown,
    @ApiBody(issueRemoteLinkInputSchema) body: unknown) {
    const {version} = parse(optionalVersion, query);
    return this.links.update(req.actor, key, parse(idSchema, id).toLowerCase(), parse(issueRemoteLinkInputSchema, body), version);
  }

  @Delete(':remoteLinkId')
  @UnscopedParams('remoteLinkId')
  @Require(edit, 'issueKey')
  @HttpCode(204)
  removeById(@Req() req: ActorRequest, @Param('issueKey') key: string,
    @ApiParam('remoteLinkId', idSchema) id: string, @ApiQuery(optionalVersion) query: unknown) {
    const {version} = parse(optionalVersion, query);
    return this.links.remove(req.actor, key, {id: parse(idSchema, id)}, version);
  }

  @Delete()
  @Require(edit, 'issueKey')
  @HttpCode(204)
  removeByGlobalId(@Req() req: ActorRequest, @Param('issueKey') key: string,
    @ApiQuery(issueRemoteLinkDeleteQuerySchema) query: unknown) {
    return this.links.remove(req.actor, key, parse(issueRemoteLinkDeleteQuerySchema, query));
  }
}
