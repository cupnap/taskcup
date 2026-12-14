import {Controller, Get, HttpCode, Inject, Injectable, Post, Req} from '@nestjs/common';
import {taskcupPipeline, taskcupNumber,idSchema, issueKeySchema, pageResultSchema, searchPageSchema, type Actor} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService, ApiError, Database, parse, Require, type ActorRequest} from '../../core';
import {ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {guestDirectoryFilter, projectDirectoryPeople} from '../../core/guest-access';
import {byName, queryPage} from '../../core/pagination';
import {queueCredential} from '../../core/queued-actor';
import {requireLiveMutationToken} from '../../core/token-admission';
import {IssueReader, IssueScopeErrors, type IssueConnection} from '../issues';
import {MailSettings} from '../mail';

const empty = z.object({}).strict();
const recipientSchema = z.object({id:idSchema,name:z.string()});
const shareSchema = z.object({
  recipientIds:taskcupPipeline(z.array(taskcupPipeline(idSchema.transform(id => id.toLowerCase()))).min(1).max(20).transform(ids => [...new Set(ids)])),
  message:z.string().trim().max(2000).regex(/^[^\0\p{Cs}]*$/u).default(''),
}).strict();

type Scope = {issueId: string; projectId: string};
type Selection = {sql: string; values: readonly unknown[]};

@Injectable()
export class IssueShare {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(IssueReader) private readonly issues: IssueReader,
    @Inject(MailSettings) private readonly settings: MailSettings,
  ) {}

  private async selection(actor: Actor, scope: Scope, client: IssueConnection, ids?: string[]): Promise<Selection> {
    await this.access.requireProject(actor,'project.members.view',scope.projectId,client,undefined,'read');
    const people = await this.access.issuePeople(scope,client,ids);
    const values = [...people.values];
    const sender = '$' + values.push(actor.id);
    const browse = await this.access.can(actor,'permission-directory.people.browse',{},client,'read');
    const inRoster = browse ? '' : `AND person.id IN (${projectDirectoryPeople('$' + values.push(scope.projectId))})`;
    return {
      sql:`SELECT person.id,person.name,sha256(convert_to(v.email,'UTF8')) AS address_hash FROM (${people.sql}) person
        JOIN users u ON u.id=person.id AND NOT u.service_account AND directory_product_allowed(u)
        JOIN mail_verified_addresses v ON v.user_id=u.id AND v.email=u.email
        WHERE ${guestDirectoryFilter(sender,'person.id')} ${inRoster}`,
      values,
    };
  }

  async recipients(actor: Actor, key: string, page: z.infer<typeof searchPageSchema>) {
    const {id:issueId,projectId} = await this.issues.find(actor,{key});
    const selection = await this.selection(actor,{issueId,projectId},this.db.pool);
    const q = '$' + (selection.values.length + 1);
    return queryPage<{id: string; name: string}>(this.db,{
      sql:`SELECT id,name FROM (${selection.sql}) recipients WHERE strpos(lower(name),lower(${q}))>0 OR ${q}=''`,
      values:[...selection.values,page.q ?? ''],
    },page,byName);
  }

  request(actor: Actor, key: string, input: z.infer<typeof shareSchema>) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client,'shared');
      const {id:issueId,projectId} = await this.issues.find(actor,{key},client);
      await this.access.requireProject(actor,'issue-ops.share',projectId,client,issueId);
      await requireLiveMutationToken(client,actor,projectId);
      await this.settings.ensureEnabled(client);
      const selection = await this.selection(actor,{issueId,projectId},client,input.recipientIds);
      const {rows} = await client.query<{id: string}>(
        `WITH recipients AS MATERIALIZED (${selection.sql}), deliveries AS (
          INSERT INTO mail_delivery(user_id,issue_id,actor_id,available_at)
          SELECT id,$${selection.values.length + 1},$${selection.values.length + 2},'infinity'
          FROM recipients ORDER BY id RETURNING id,user_id
        )
        INSERT INTO issue_ops_mail_shares(delivery_id,project_id,actor_id,credential,address_hash,message)
        SELECT d.id,$${selection.values.length + 3},$${selection.values.length + 2},$${selection.values.length + 4},
          r.address_hash,$${selection.values.length + 5}
        FROM deliveries d JOIN recipients r ON r.id=d.user_id RETURNING delivery_id AS id`,
        [...selection.values,issueId,actor.id,projectId,queueCredential(actor),input.message],
      );
      if (rows.length !== input.recipientIds.length)
        throw new ApiError(404,'NOT_FOUND','Share recipient not found');
      tx.publish({type:'issue-ops.share.requested',payload:{deliveryIds:rows.map(({id}) => id)}});
      return {queued:rows.length};
    });
  }
}

@Controller('issues/:issueKey/share')
@IssueScopeErrors()
export class IssueShareController {
  constructor(@Inject(IssueShare) private readonly shares: IssueShare) {}

  @Get('recipients')
  @Require('issue-ops.share','issueKey')
  @ApiResponse(pageResultSchema(recipientSchema))
  recipients(@Req() req: ActorRequest, @ApiParam('issueKey',issueKeySchema) key: string,
    @ApiQuery(searchPageSchema) query: unknown) {
    return this.shares.recipients(req.actor,key,parse(searchPageSchema,query));
  }

  @Post()
  @HttpCode(202)
  @Require('issue-ops.share','issueKey')
  @ApiResponse(z.object({queued:taskcupNumber().int().min(1)}))
  share(@Req() req: ActorRequest, @ApiParam('issueKey',issueKeySchema) key: string,
    @ApiBody(shareSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.shares.request(req.actor,key,parse(shareSchema,body));
  }
}
