import {requireSiteFeature} from '../../core/site-settings';
import {
  Controller, Delete, Get, HttpCode, Inject, Injectable, Post, Req,
} from '@nestjs/common';
import {
  createIssueLinkSchema, defaultIssueLinkLabels, idSchema, issueConfigDirectionSchema, issueKeySchema, issueLinkSchema,
  pageResultSchema, pageSchema, type Actor, type Issue, type IssueConfigDirection, type IssueLink, type IssueLinkType,
} from '@taskcup/shared';
import { AccessService, ApiError, Database, intersectReadScopes, parse, Require, UnscopedParams, type ActorRequest, type Transaction } from '../../core';
import { ApiAdditionalResponse, ApiBody, ApiParam, ApiQuery, ApiResponse } from '../../core/api-schema';
import { lockIssueConfiguration } from '../../core/issue-configuration';
import { queryPage } from '../../core/pagination';
import { recordIssueChanges, recordIssueChangesFrom } from './changes';
import { IssueScopeErrors } from './scope';
import { IssueReader, visibleIssues } from './reader';

type Endpoint = Pick<Issue, 'id' | 'key' | 'projectId' | 'title'>;
type Direction = {type: string; label: string};
type LinkRow = Omit<IssueLink, 'label'> & Direction & {reverseType: string; reverseLabel: string};
export type LinkTypeRow = {outward_key: string; inward_key: string; outward: string; inward: string; is_symmetric: boolean};
export type RestIssueLink = {
  id:string; external:string|null; issueExternal:string|null;
  outward:boolean; type:{id:string;name:string;outward:string;inward:string};
  issue:{id:string;key:string;fields:{summary:string}};
};

const direction = (id: string, outward: string, inward: string) =>
  `CASE WHEN l.source_id=${id} THEN lt.${outward} ELSE lt.${inward} END`;
const linkNotFound = () => new ApiError(404, 'NOT_FOUND', 'Issue link not found');

function labelledDirection({type, label}: Direction) {
  return label === defaultIssueLinkLabels[type] ? {} : {label};
}
function linkView({id, type, label, issue}: LinkRow): IssueLink {
  return {id, type, issue, ...labelledDirection({type, label})};
}

// The old history remains tied to the old direction keys. Existing
// destination links are kept when a migration collapses duplicates.
export async function rewriteIssueLinks(
  tx: Transaction, actorId: string, source: LinkTypeRow, replacement: LinkTypeRow | undefined, ids: string[],
) {
  const values: unknown[] = [source.outward_key, JSON.stringify(defaultIssueLinkLabels), ids];
  const ctes = [`removed AS (
    DELETE FROM issue_links WHERE kind=$1 AND id=ANY($3::uuid[]) RETURNING id,source_id,target_id
  )`];
  const rows: string[] = [];
  function history(table: string, definition: LinkTypeRow, removing: boolean) {
    const outwardKey = '$' + values.push(definition.outward_key);
    const inwardKey = '$' + values.push(definition.inward_key);
    const outward = '$' + values.push(definition.outward);
    const inward = '$' + values.push(definition.inward);
    const snapshot = `jsonb_strip_nulls(jsonb_build_object('id',link.id,'issueId',side.peer,'kind',side.kind,
      'label',CASE WHEN side.label IS DISTINCT FROM ($2::jsonb->>side.kind) THEN side.label END))`;
    rows.push(`SELECT side.issue_id,'link' AS field,
        ${removing ? snapshot : 'NULL::jsonb'} AS before,${removing ? 'NULL::jsonb' : snapshot} AS after
      FROM ${table} link
      CROSS JOIN LATERAL (VALUES (link.source_id,link.target_id,${outwardKey}::text,${outward}::text),
        (link.target_id,link.source_id,${inwardKey}::text,${inward}::text)) side(issue_id,peer,kind,label)`);
  }
  history('removed', source, true);
  if (replacement) {
    const kind = '$' + values.push(replacement.outward_key);
    const sym = '$' + values.push(replacement.is_symmetric);
    ctes.push(`inserted AS (
      INSERT INTO issue_links(source_id,target_id,kind)
      SELECT CASE WHEN ${sym} THEN least(source_id,target_id) ELSE source_id END,
             CASE WHEN ${sym} THEN greatest(source_id,target_id) ELSE target_id END,${kind}
      FROM removed
      ON CONFLICT (source_id,target_id,kind) DO NOTHING
      RETURNING id,source_id,target_id
    )`);
    history('inserted', replacement, false);
  }
  await recordIssueChangesFrom(tx, actorId, {cte: ctes.join(','), sql: rows.join(' UNION ALL '), values});
}

@Injectable()
export class IssueLinks {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(IssueReader) private readonly reader: IssueReader,
  ) {}

  // Callers have already read the issue itself. Its links are found through the endpoint indexes first and
  // each other endpoint is read by id: without statistics a join to the visible issues scanned the project.
  // A delegated owner must also be able to read the issue, which the caller did not check.
  private readableLinks(actor: Actor, issueId: string, includeArchived = false, owner?: Actor) {
    const actorScope = visibleIssues(this.access, actor, includeArchived);
    const delegated = !!owner && owner.id!==actor.id;
    const visible = delegated
      ? intersectReadScopes(actorScope,visibleIssues(this.access,owner,includeArchived)) : actorScope;
    const own = '$' + (visible.values.length + 1);
    return {
      sql: `WITH visible AS NOT MATERIALIZED (${visible.sql}), linked AS MATERIALIZED (
          SELECT id,kind,source_id,target_id,target_id AS other_id FROM issue_links WHERE source_id=${own}
          UNION ALL
          SELECT id,kind,source_id,target_id,source_id FROM issue_links WHERE target_id=${own} AND source_id<>${own}
        )
        SELECT l.id,${direction(own, 'outward_key', 'inward_key')} AS type,
          ${direction(own, 'outward', 'inward')} AS label,
          ${direction(own, 'inward_key', 'outward_key')} AS "reverseType",
          ${direction(own, 'inward', 'outward')} AS "reverseLabel",
          jsonb_build_object('id',other.id,'projectId',other.project_id,'key',p.key || '-' || other.number,'title',other.title) AS issue
        FROM linked l
        JOIN issue_link_types lt ON lt.outward_key=l.kind
        JOIN LATERAL (SELECT v.id,v.project_id,v.number,v.title FROM visible v WHERE v.id=l.other_id AND v.deleted_at IS NULL OFFSET 0) other ON true
        JOIN projects p ON p.id=other.project_id
        WHERE ${delegated ? `EXISTS (SELECT FROM visible o WHERE o.id=${own} AND o.deleted_at IS NULL)` : 'true'}`,
      values: [...visible.values, issueId],
    };
  }

  async list(actor: Actor, key: string, query: unknown) {
    const page = parse(pageSchema, query);
    const issue = await this.reader.findReadable(actor, {key});
    const result = await queryPage<LinkRow>(this.db,this.readableLinks(actor,issue.id,!!issue.archivedAt), page, {
      keys: [{column:'type'}], id: {column:'id'},
    });
    return {...result, items: result.items.map(linkView)};
  }

  async restLinks(client:Pick<Transaction['client'],'query'>,actor:Actor,ids:string[]) {
    const visible = visibleIssues(this.access,actor,true);
    const targets = '$'+(visible.values.length+1);
    const {rows} = await client.query<RestIssueLink & {owner:string}>(`WITH visible AS NOT MATERIALIZED (${visible.sql}), linked AS (
      SELECT id,rest_id,kind,source_id AS owner,target_id AS other,true AS outward FROM issue_links WHERE source_id=ANY(${targets}::uuid[])
      UNION ALL
      SELECT id,rest_id,kind,target_id,source_id,false FROM issue_links WHERE target_id=ANY(${targets}::uuid[])
    )
    SELECT l.owner,l.id,l.rest_id::text AS external,i.rest_id::text AS "issueExternal",l.outward,
      jsonb_build_object('id',t.id,'name',t.name,'outward',t.outward,'inward',t.inward) AS type,
      jsonb_build_object('id',i.id,'key',p.key || '-' || i.number,'fields',jsonb_build_object('summary',i.title)) AS issue
    FROM linked l JOIN visible i ON i.id=l.other AND i.deleted_at IS NULL
    JOIN projects p ON p.id=i.project_id JOIN issue_link_types t ON t.outward_key=l.kind`,
    [...visible.values,ids]);
    const grouped = new Map<string,RestIssueLink[]>();
    for (const {owner,...link} of rows) {
      const entries = grouped.get(owner) ?? [];
      entries.push(link);
      grouped.set(owner,entries);
    }
    return grouped;
  }

  async editableLinks(tx:Transaction,actor:Actor,issue:Endpoint) {
    await lockIssueConfiguration(tx.client);
    await this.access.requireProject(actor,'link.manage',issue.projectId,tx.client,issue.id,'write');
    const links = this.readableLinks(actor,issue.id);
    const {rows} = await tx.client.query<LinkRow>(links.sql + ' ORDER BY l.id LIMIT 101',links.values);
    if (rows.length>100) throw new ApiError(400,'INVALID_INPUT','Use individual link routes for more than 100 links');
    return rows;
  }

  async restType(tx:Transaction,ref:{id?:string;name?:string},inward:boolean) {
    const {rows:[type]} = await tx.client.query<LinkTypeRow>(
      `SELECT outward_key,inward_key FROM issue_link_types WHERE retired_at IS NULL AND
        (id=$1 OR lower(name)=lower($2) OR lower(outward_key)=lower($2))
        ORDER BY (lower(name)=lower($2)) DESC NULLS LAST LIMIT 1`,[ref.id ?? null,ref.name ?? null]);
    if (!type) throw new ApiError(404,'NOT_FOUND','Issue link type not found');
    return inward ? type.inward_key : type.outward_key;
  }

  async types(actor: Actor, key: string, query: unknown) {
    const page = parse(pageSchema, query);
    await this.reader.find(actor, {key});
    const {items, nextCursor} = await queryPage<Omit<IssueConfigDirection, 'legacyLabel'>>(this.db, {
      sql: `SELECT outward_key AS key,outward AS label FROM issue_link_types WHERE retired_at IS NULL
        UNION ALL SELECT inward_key,inward FROM issue_link_types WHERE retired_at IS NULL AND NOT is_symmetric`,
    }, page, {keys: [{column: 'label'}], id: {column: 'key'}});
    return {items: items.map(item => ({...item, legacyLabel: item.label === defaultIssueLinkLabels[item.key]})), nextCursor};
  }

  private async lockEndpoints(tx: Transaction, actor: Actor, from: Endpoint, to: Endpoint) {
    await tx.client.query(
      'SELECT id FROM issues WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [[from.id, to.id]],
    );
    const source = await this.reader.find(actor, {id: from.id}, tx.client);
    const target = await this.reader.find(actor, {id: to.id}, tx.client);
    await this.access.requireProject(actor, 'link.manage', source.projectId, tx.client, source.id);
    if (target.projectId !== source.projectId)
      await this.access.requireProject(actor, 'issue.view', target.projectId, tx.client, target.id, 'write');
    return {source, target};
  }

  private async audit(tx: Transaction, actor: Actor, source: Endpoint, target: Endpoint,
    link: Pick<LinkRow, 'id' | 'type' | 'label' | 'reverseType' | 'reverseLabel'>, action: 'added' | 'deleted') {
    const sides = [
      {issue: source, other: target, type: link.type, label: link.label},
      {issue: target, other: source, type: link.reverseType, label: link.reverseLabel},
    ];
    for (const {issue, other, type, label} of sides) {
      const value = {id: link.id, issueId: other.id, kind: type, ...labelledDirection({type, label})};
      await recordIssueChanges(tx, issue, actor.id, [{
        field: 'link', before: action === 'deleted' ? value : null, after: action === 'added' ? value : null,
      }]);
      tx.publish({type: `issue.link.${action}`, payload: {
        projectId: issue.projectId, issueId: issue.id, actorId: actor.id, relatedIssueIds: [other.id],
      }});
    }
  }

  async create(actor: Actor, key: string, body: unknown): Promise<IssueLink> {
    const {type, targetKey} = parse(createIssueLinkSchema, body);
    return this.db.transaction(async (tx) => {
      const {client} = tx;
      await lockIssueConfiguration(client);
      const from = await this.reader.find(actor, {key}, client);
      await this.access.requireProject(actor, 'link.manage', from.projectId, client, from.id);
      const to = await this.reader.find(actor, {key: targetKey}, client);
      if (from.id === to.id) throw new ApiError(400, 'INVALID_INPUT', 'Cannot link an issue to itself');
      const {source, target} = await this.lockEndpoints(tx, actor, from, to);
      const {rows: [catalogue]} = await client.query<LinkTypeRow>(
        `SELECT outward_key,inward_key,outward,inward,is_symmetric FROM issue_link_types
         WHERE (outward_key=$1 OR inward_key=$1) AND retired_at IS NULL`, [type],
      );
      if (!catalogue) {
        const result = await client.query(
          `SELECT 1 FROM issue_link_types t JOIN issue_config_migrations m ON m.source_ids @> ARRAY[t.id]
           WHERE m.state<>'completed' AND (t.outward_key=$1 OR t.inward_key=$1) LIMIT 1`, [type],
        );
        if (result.rowCount) throw new ApiError(409, 'ISSUE_CONFIG_MIGRATING', 'This issue link type is being replaced');
        throw new ApiError(404, 'NOT_FOUND', 'Issue link type not found');
      }
      await requireSiteFeature(client, 'links');
      const reversed = catalogue.outward_key !== type;
      const swap = reversed || (catalogue.is_symmetric && source.id > target.id);
      const {rows: [created]} = await client.query<{id: string}>(
        `INSERT INTO issue_links(source_id,target_id,kind) VALUES($1,$2,$3)
         ON CONFLICT(source_id,target_id,kind) DO NOTHING RETURNING id`,
        [swap ? target.id : source.id, swap ? source.id : target.id, catalogue.outward_key],
      );
      if (!created) throw new ApiError(409, 'CONFLICT', 'Issue link already exists');
      const {id, projectId, key: linkedKey, title} = target;
      const link = {
        id: created.id, type, label: reversed ? catalogue.inward : catalogue.outward,
        reverseType: reversed ? catalogue.outward_key : catalogue.inward_key,
        reverseLabel: reversed ? catalogue.outward : catalogue.inward,
        issue: {id, projectId, key: linkedKey, title},
      };
      await this.audit(tx, actor, source, target, link, 'added');
      return linkView(link);
    });
  }

  async remove(actor: Actor, key: string, input: string) {
    return this.removeMatching(actor,key,{id:parse(idSchema,input)});
  }

  async removeMatching(actor: Actor, key: string, match: {id?:string; type?:IssueLinkType; targetId?:string},
    scope?: {owner:Actor; projectIds:string[]|null}) {
    await this.db.transaction(async (tx) => {
      await lockIssueConfiguration(tx.client);
      const issue = await this.reader.find(actor, {key}, tx.client);
      await this.access.requireProject(actor, 'link.manage', issue.projectId, tx.client, issue.id);
      const linkQuery = this.readableLinks(actor, issue.id, false, scope?.owner);
      const values: unknown[] = [...linkQuery.values];
      const restrict = [
        match.id && 'id=$'+values.push(match.id),
        match.type && 'type=$'+values.push(match.type),
        match.targetId && "issue->>'id'=$"+values.push(match.targetId),
        scope?.projectIds && "(issue->>'projectId')::uuid=ANY($"+values.push(scope.projectIds)+')',
      ].filter(Boolean);
      const filter = restrict.length ? 'WHERE '+restrict.join(' AND ') : '';
      const {rows: links} = await tx.client.query<LinkRow>(
        `SELECT * FROM (${linkQuery.sql}) link ${filter} ORDER BY id LIMIT 101`, values,
      );
      if (match.id && !links.length) throw linkNotFound();
      if (links.length>100) throw new ApiError(422,'AUTOMATION_LIMIT','Too many work item links for one action');
      for (const link of links) {
        const {source, target} = await this.lockEndpoints(tx, actor, issue, link.issue);
        if (scope?.projectIds && !scope.projectIds.includes(target.projectId)) throw linkNotFound();
        const result = await tx.client.query('DELETE FROM issue_links WHERE id=$1', [link.id]);
        if (!result.rowCount) throw linkNotFound();
        await this.audit(tx, actor, source, target, link, 'deleted');
      }
    });
  }

  // Both link endpoints participate in visibility. Keep the row for trash restore
  // and report the loss of access through surviving issues' history and events.
  async unlinkDeletedIssues(tx: Transaction, actor: Actor, deletedIds: string[]) {
    const {rows} = await tx.client.query<{id: string; projectId: string; relatedIssueIds: string[]}>(`
       WITH removed AS MATERIALIZED (
         SELECT id,source_id,target_id,kind FROM issue_links
         WHERE source_id=ANY($1::uuid[]) OR target_id=ANY($1::uuid[])
       ), surviving AS (
         SELECT i.id,i.project_id,l.id AS link_id,${direction('i.id', 'outward_key', 'inward_key')} AS kind,
           ${direction('i.id', 'outward', 'inward')} AS label,
           CASE WHEN l.source_id=i.id THEN l.target_id ELSE l.source_id END AS other_id
         FROM removed l JOIN issue_link_types lt ON lt.outward_key=l.kind
         JOIN issues i ON (i.id=l.source_id OR i.id=l.target_id) AND i.deleted_at IS NULL
       ), history AS (
         INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value)
         SELECT id,$2,'link',jsonb_strip_nulls(jsonb_build_object('id',link_id,'kind',kind,'issueId',other_id,
           'label',CASE WHEN label IS DISTINCT FROM $3::jsonb->>kind THEN label END)),'null'::jsonb FROM surviving
       )
       SELECT id,project_id AS "projectId",array_agg(DISTINCT other_id) AS "relatedIssueIds"
       FROM surviving GROUP BY id,project_id`, [deletedIds, actor.id, JSON.stringify(defaultIssueLinkLabels)],
    );
    for (const {id, projectId, relatedIssueIds} of rows)
      tx.publish({type: 'issue.link.deleted', payload: {projectId, issueId: id, actorId: actor.id, relatedIssueIds}});
  }
}

@Controller('issues/:issueKey/links')
@Require('issue.view', 'issueKey')
@IssueScopeErrors()
export class IssueLinksController {
  constructor(@Inject(IssueLinks) private readonly links: IssueLinks) {}

  @Get()
  @ApiResponse(pageResultSchema(issueLinkSchema))
  list(@Req() req: ActorRequest, @ApiParam('issueKey', issueKeySchema) key: string, @ApiQuery(pageSchema) query: unknown) {
    return this.links.list(req.actor, key, query);
  }

  @Get('types')
  @ApiResponse(pageResultSchema(issueConfigDirectionSchema))
  types(@Req() req: ActorRequest, @ApiParam('issueKey', issueKeySchema) key: string, @ApiQuery(pageSchema) query: unknown) {
    return this.links.types(req.actor, key, query);
  }

  @ApiAdditionalResponse(409)
  @Post()
  @Require('link.manage', 'issueKey')
  @ApiResponse(issueLinkSchema)
  create(@Req() req: ActorRequest, @ApiParam('issueKey', issueKeySchema) key: string, @ApiBody(createIssueLinkSchema) body: unknown) {
    return this.links.create(req.actor, key, body);
  }

  @Delete(':linkId')
  @Require('link.manage', 'issueKey')
  @UnscopedParams('linkId')
  @HttpCode(204)
  remove(@Req() req: ActorRequest, @ApiParam('issueKey', issueKeySchema) key: string, @ApiParam('linkId', idSchema) linkId: string) {
    return this.links.remove(req.actor, key, linkId);
  }
}
