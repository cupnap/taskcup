import { Controller, Get, Inject, Injectable, Patch, Post, Req, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { idSchema, localizationText, pageResultSchema, pageSchema, pluginRequestDecisionSchema, pluginRequestInputSchema,
  pluginRequestAdminSchema, pluginRequestSchema, type Actor, type PluginRequest, type PluginRequestAdminEntry } from '@taskcup/shared';
import { AccessService, ApiError, Database, notFound, parse, Require, UnscopedParams, type ActorRequest, type Transaction } from '../../core';
import { ApiBody, ApiParam, ApiQuery, ApiResponse } from '../../core/api-schema';
import { queryPage } from '../../core/pagination';
import { admittedAccount } from '../../core/selectable-people';
import { positiveSetting } from '../../core/token-admission';
import { enqueueMailNotice, escapeMailHtml, MailNotices } from '../mail';
import { lockNotificationState, publishNotificationChange } from '../notifications';

const columns = `id,name,description,status,revision,created_at AS "createdAt",decided_at AS "decidedAt"`;
const ordering = {keys:[{column:'createdAt',direction:'desc' as const}],id:{column:'id',direction:'desc' as const}};
const notice='plugins.request.decision';
const pendingNotice='plugins.request.pending';
const requester=`(SELECT jsonb_build_object('id',u.id,'name',u.name) FROM users u WHERE u.id=r.requester_id) AS requester`;

function localizedRequestNotice(actor: Actor, template: typeof notice | typeof pendingNotice, status?: string) {
  const locale = actor.language ?? 'en';
  const key = 'notice.' + template;
  return {
    subject: localizationText(locale, key + '.subject')!,
    text: localizationText(locale, key + '.body')!,
    fields: status ? {status} : undefined,
    renderHtml: (text: string) => '<p>' + escapeMailHtml(text) + '</p>',
  };
}

async function notifyReviewers(tx:Transaction,access:AccessService,requestId:string) {
  const {client}=tx;
  const {rows}=await client.query<Actor>(`SELECT id,sysadmin,'' AS "sessionId",language,
    directory_actions(u) AS "directoryActions" FROM users u
    WHERE ${admittedAccount('u')} AND NOT service_account
      AND (sysadmin OR 'plugins.request.review'=ANY(directory_actions(u)))`);
  const recipients:string[]=[];
  for (const actor of rows) {
    if (await access.can(actor,'plugins.request.review',{},client)) recipients.push(actor.id);
  }
  if (!recipients.length) return;
  await lockNotificationState(tx,recipients);
  await client.query(`WITH inserted AS (
    INSERT INTO notifications(user_id,system_notice,first_event_at,last_event_at)
    SELECT user_id,$2,statement_timestamp(),statement_timestamp()
    FROM notification_state WHERE user_id=ANY($1::uuid[]) RETURNING user_id
  ) UPDATE notification_state s SET unread_count=s.unread_count+1 FROM inserted WHERE s.user_id=inserted.user_id`,
  [recipients,pendingNotice]);
  publishNotificationChange(tx,recipients);
  for (const recipient of recipients) await enqueueMailNotice(client,pendingNotice,requestId,recipient);
}

@Injectable()
export class PluginRequestNotices implements OnModuleInit,OnModuleDestroy {
  private readonly cleanup:Array<()=>void>=[];
  constructor(@Inject(MailNotices) private readonly notices:MailNotices,@Inject(AccessService) private readonly access:AccessService) {}
  onModuleInit() {
    this.cleanup.push(this.notices.register(notice,async (actor,id,client)=>{
      const {rows:[row]}=await client.query<{status:string}>(
        "SELECT status FROM plugin_requests WHERE id=$1 AND requester_id=$2 AND status<>'pending'",[id,actor.id]);
      if (!row) return;
      return localizedRequestNotice(actor, notice, row.status);
    }));
    this.cleanup.push(this.notices.register(pendingNotice,async (actor,id,client)=>{
      if (!await this.access.can(actor,'plugins.request.review',{},client)) return;
      const {rowCount}=await client.query("SELECT FROM plugin_requests WHERE id=$1 AND status='pending'",[id]);
      if (!rowCount) return;
      return localizedRequestNotice(actor, pendingNotice);
    }));
  }
  onModuleDestroy() {for (const unsubscribe of this.cleanup) unsubscribe();}
}

@Controller('plugins/requests')
export class PluginRequestUser {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService) {}

  @Get() @Require('plugins.request.read') @ApiResponse(pageResultSchema(pluginRequestSchema))
  list(@Req() req:ActorRequest,@ApiQuery(pageSchema) query:unknown) {
    return queryPage(this.db,{sql:`SELECT ${columns} FROM plugin_requests WHERE requester_id=$1`,values:[req.actor.id]},
      parse(pageSchema,query),ordering);
  }

  @Post() @Require('plugins.request.create') @ApiResponse(pluginRequestSchema)
  create(@Req() req:ActorRequest,@ApiBody(pluginRequestInputSchema) body:unknown) {
    const {name,description}=parse(pluginRequestInputSchema,body);
    return this.db.transaction(async tx=>{
      // Each request mails every reviewer, so a requester gets a protective daily allowance.
      await tx.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,4140))',[req.actor.id]);
      const {rows:[row]}=await tx.client.query<PluginRequest>(`
        INSERT INTO plugin_requests(requester_id,name,description) VALUES($1,$2,$3)
        ON CONFLICT DO NOTHING RETURNING ${columns}`,[req.actor.id,name,description]);
      if (!row) throw new ApiError(409,'PLUGIN_REQUEST_EXISTS','An open request already exists for this app');
      const allowance=positiveSetting('PLUGIN_REQUESTS_PER_DAY',5);
      const {rows:[recent]}=await tx.client.query<{count:number}>(`SELECT count(*)::int AS count FROM (
        SELECT 1 FROM plugin_requests WHERE requester_id=$1 AND created_at>statement_timestamp()-interval '1 day' LIMIT $2) r`,
      [req.actor.id,allowance+1]);
      if (recent!.count>allowance)
        throw new ApiError(429,'PLUGIN_REQUEST_RATE','You reached the daily limit of app requests. Try again tomorrow.');
      await notifyReviewers(tx,this.access,row.id);
      tx.publish({type:'plugins.request.changed',payload:{requestId:row.id,operation:'requested'}});
      return row;
    });
  }
}

@Controller('admin/plugins/requests')
@Require('plugins.request.review')
export class PluginRequestAdmin {
  constructor(@Inject(Database) private readonly db:Database) {}

  @Get() @ApiResponse(pageResultSchema(pluginRequestAdminSchema))
  list(@ApiQuery(pageSchema) query:unknown) {
    return queryPage(this.db,{sql:`SELECT ${columns},${requester} FROM plugin_requests r`,values:[]},parse(pageSchema,query),ordering);
  }

  @Patch(':requestId') @UnscopedParams('requestId') @ApiResponse(pluginRequestAdminSchema)
  decide(@Req() req:ActorRequest,@ApiParam('requestId',idSchema) rawId:string,@ApiBody(pluginRequestDecisionSchema) body:unknown) {
    const id=parse(idSchema,rawId);
    const {status,revision}=parse(pluginRequestDecisionSchema,body);
    return this.db.transaction(async tx=>{
      const {rows:[row]}=await tx.client.query<PluginRequestAdminEntry>(`
        UPDATE plugin_requests r SET status=$2,revision=revision+1,decided_at=clock_timestamp(),decided_by=$4
        WHERE id=$1 AND revision=$3 AND status='pending' RETURNING ${columns},${requester}`,[id,status,revision,req.actor.id]);
      if (!row) {
        const found=await tx.client.query('SELECT 1 FROM plugin_requests WHERE id=$1',[id]);
        if (!found.rowCount) throw notFound();
        throw new ApiError(409,'PLUGIN_REQUEST_CHANGED','This request has already been reviewed');
      }
      tx.publish({type:'plugins.request.changed',payload:{requestId:id,operation:status}});
      await enqueueMailNotice(tx.client,notice,id,row.requester.id);
      return row;
    });
  }
}
