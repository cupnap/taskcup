import {Controller,Delete,Get,Header,HttpCode,Inject,Post,Req,Res} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {Response} from 'express';
import {dateTimeCheck,urlCheck,idSchema,pageSchema,pageResultSchema,webhookCreateSchema,oauthApiScopes} from '@taskcup/shared';
import {AccessService,ApiError,Database,Require,UnscopedParams,parse,type ActorRequest} from '../../core';
import {ApiBody,ApiRequestHeaders,ApiParam,ApiQuery,ApiResponse,ApiSecurity} from '../../core/api-schema';
import {apiResource} from '../../core/oauth-resources';
import {outboundUrl,requireOutgoingDomain} from '../../core/outbound-policy';
import {queryPage} from '../../core/pagination';
import {requireLiveMutationToken} from '../../core/token-admission';
import {lockStoredQueryFields,QueryService} from '../query';
import {SecretStore} from '../secrets';
import {WebhookSubscriptions,cancelPending,oauthWebhookGap,oauthWebhookLifetime,oauthWebhookReconnect,webhookSecret} from '../webhooks';
import {credential,lockConsent} from './store';

const events=z.enum(['issue.created','issue.updated','issue.deleted','issue.commented','issue.comment.edited','issue.comment.deleted','releases.changed','comment.pin.changed','comment.reaction.changed']);
const trigger=z.enum(['issueTransitioned','versionCreated']);
const triggerEvents={issueTransitioned:'issue.updated',versionCreated:'releases.changed'} as const;
const input=webhookCreateSchema.pick({url:true,tql:true}).extend({
  events:z.array(events).min(1).max(events.options.length).refine(a=>new Set(a).size===a.length),
  trigger:trigger.optional(),
  autoRenew:z.boolean().optional(),
}).strict().refine(value=>!value.trigger || (value.events.length===1 && value.events[0]===triggerEvents[value.trigger]),{
  path:['events'],message:'The trigger requires its corresponding event',
});
const item=z.object({id:idSchema,url:z.string().check(urlCheck),events:z.array(events),tql:z.string(),expiresAt:z.string().check(dateTimeCheck),
  trigger:trigger.nullable(),autoRenew:z.boolean(),reconnectRequired:z.boolean(),deliveryGapSince:z.string().check(dateTimeCheck).nullable()});
const columns=`id,url,events,tql,oauth_expires_at AS "expiresAt",oauth_trigger AS trigger,
  oauth_auto_renew AS "autoRenew",${oauthWebhookReconnect} AS "reconnectRequired",${oauthWebhookGap} AS "deliveryGapSince"`;
const scope='oauth_grant_id=$1 AND project_id=$2 AND deleted_at IS NULL';
const missing=()=>new ApiError(404,'NOT_FOUND','Webhook not found');
const grace="interval '90 days'";
const renewable=`(oauth_auto_renew OR oauth_expires_at + ${grace}>statement_timestamp())`;
const renewalInput=z.object({autoRenew:z.literal(true).optional()}).strict().optional();

@Controller('oauth/projects/:projectId/webhooks')
@Require('oauth.webhooks','projectId')
@ApiSecurity(...oauthApiScopes.map(scope=>({oauth2:['manage:webhook',scope]})))
export class OAuthWebhooks {
  constructor(@Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(WebhookSubscriptions) private readonly hooks:WebhookSubscriptions,
    @Inject(QueryService) private readonly query:QueryService,
    @Inject(SecretStore) private readonly secrets:SecretStore) {}

  @Get() @ApiResponse(pageResultSchema(item))
  list(@Req() req:ActorRequest,@ApiQuery(pageSchema) page:unknown) {
    return queryPage<z.infer<typeof item>>(this.db,{sql:`SELECT ${columns} FROM webhook_subscriptions
      WHERE ${scope} AND ${renewable}`,values:[req.actor.token!.oauthGrantId,req.scope!.projectId]},
    parse(pageSchema,page),{keys:[],id:{column:'id'}});
  }

  @Post() @ApiResponse(item.extend({secret:z.string()})) @Header('Cache-Control','no-store')
  @ApiRequestHeaders({Location:z.string().check(urlCheck)})
  async register(@Req() req:ActorRequest,@ApiBody(input) body:unknown,@Res({passthrough:true}) res:Response) {
    const values=parse(input,body);
    const destination=outboundUrl(values.url);
    if (destination.hash)
      throw new ApiError(400,'INVALID_INPUT','Invalid webhook URL');
    const grantId=req.actor.token!.oauthGrantId!;
    const projectId=req.scope!.projectId!;
    const bindings = await this.query.validate(req.actor,values.tql || undefined);
    const registered=await this.db.transaction(async ({client})=>{
      await lockConsent(client,req.actor.token!.oauthClientId!,req.actor.id);
      // Serialize the five registrations available to one app for this user across projects.
      const {rows:[app]}=await client.query<{client_uri:string|null;redirect_uris:string[];name:string}>(`SELECT c.client_uri,c.redirect_uris,c.name
        FROM oauth_grants g JOIN oauth_clients c ON c.id=g.client_id WHERE g.id=$1 FOR UPDATE OF g`,[grantId]);
      if (!app) throw missing();
      const urls=app.client_uri?[app.client_uri]:app.redirect_uris;
      if (!urls.some(url=>new URL(url).origin===destination.origin))
        throw new ApiError(400,'INVALID_INPUT','Webhook destination must use a registered application origin');
      // DNS resolution and transport admission are performed by the outbound client on every delivery.
      if (destination.protocol!=='https:' && !(destination.protocol==='http:' && ['localhost','127.0.0.1','[::1]'].includes(destination.hostname)))
        throw new ApiError(400,'INVALID_INPUT','Webhook destination requires HTTPS');
      await requireOutgoingDomain(client,destination);
      await requireLiveMutationToken(client,req.actor,projectId);
      await this.access.requireProject(req.actor,'oauth.webhooks',projectId,client,undefined,'write');
      const count=await client.query(`SELECT FROM webhook_subscriptions WHERE oauth_grant_id=$1
        AND deleted_at IS NULL AND ${renewable} LIMIT 5`,[grantId]);
      if (count.rowCount===5) throw new ApiError(409,'OAUTH_WEBHOOK_LIMIT','Each user can register five webhooks per application');
      await lockStoredQueryFields(client,bindings);
      const id=randomUUID(),secret=credential('whsec');
      const {autoRenew,trigger,...subscription}=values;
      await this.hooks.insertSubscription(client,id,projectId,req.actor.id,req.actor.id,{...subscription,url:destination.href,name:app.name,enabled:true},secret);
      const {rows:[hook]}=await client.query(`UPDATE webhook_subscriptions SET oauth_grant_id=$2,
        oauth_expires_at=now()+${oauthWebhookLifetime},oauth_started_at=created_at,oauth_trigger=$3,
        oauth_auto_renew=$4,oauth_gap_since=(
          SELECT min(${oauthWebhookGap}) FROM webhook_subscriptions prior
          JOIN oauth_grants old ON old.id=prior.oauth_grant_id
          JOIN oauth_grants current_grant ON current_grant.id=$2 AND
            (old.client_id,old.user_id)=(current_grant.client_id,current_grant.user_id)
            AND old.resource IS NOT DISTINCT FROM current_grant.resource
          WHERE prior.project_id=$5 AND prior.url=$6 AND prior.tql=$7
            AND prior.oauth_trigger IS NOT DISTINCT FROM $3
            AND prior.events @> $8::text[] AND prior.events <@ $8::text[]
            AND (prior.deleted_at IS NOT NULL OR (NOT prior.oauth_auto_renew AND prior.oauth_expires_at<=statement_timestamp()))
        ) WHERE id=$1 RETURNING ${columns}`,
      [id,grantId,trigger??null,autoRenew??false,projectId,destination.href,subscription.tql,subscription.events]);
      return {...hook,id,secret};
    });
    res.location(apiResource()+'/oauth/projects/'+projectId+'/webhooks/'+registered.id);
    return registered;
  }

  @Post(':hookId/refresh') @HttpCode(200) @UnscopedParams('hookId') @ApiResponse(item)
  refresh(@Req() req:ActorRequest,@ApiParam('hookId',idSchema) id:string,@ApiBody(renewalInput) body:unknown) {
    const input=parse(renewalInput,body);
    return this.change(req,id,true,input?.autoRenew===true);
  }

  @Delete(':hookId') @HttpCode(204) @UnscopedParams('hookId')
  async remove(@Req() req:ActorRequest,@ApiParam('hookId',idSchema) id:string) {
    await this.change(req,id,false);
  }

  private change(req:ActorRequest,id:string,renew:boolean,autoRenew=false) {
    const key=parse(idSchema,id);
    const projectId=req.scope!.projectId!;
    return this.db.transaction(async ({client})=>{
      await requireLiveMutationToken(client,req.actor,projectId);
      await this.access.requireProject(req.actor,'oauth.webhooks',projectId,client,undefined,'write');
      const {rows:[sub]}=await client.query<{expired:boolean}>(`SELECT NOT oauth_auto_renew AND oauth_expires_at<=statement_timestamp() AS expired
        FROM webhook_subscriptions WHERE ${scope} AND id=$3 AND ${renewable} FOR UPDATE`,
      [req.actor.token!.oauthGrantId,projectId,key]);
      if (!sub) throw missing();
      if (renew) {
        if (sub.expired) await cancelPending(client,key);
        const {rows:[hook]}=await client.query(`UPDATE webhook_subscriptions SET oauth_expires_at=now()+${oauthWebhookLifetime},
          oauth_started_at=CASE WHEN $2 THEN clock_timestamp() ELSE oauth_started_at END,
          oauth_gap_since=CASE WHEN $2 THEN coalesce(oauth_gap_since,oauth_expires_at) ELSE oauth_gap_since END,
          oauth_auto_renew=oauth_auto_renew OR $3,
          queue_generation=queue_generation+$2::int,revision=revision+1 WHERE id=$1 RETURNING ${columns}`,[key,sub.expired,autoRenew]);
        return hook;
      }
      await cancelPending(client,key);
      await this.secrets.remove(client,webhookSecret(key));
      await client.query(`UPDATE webhook_subscriptions SET deleted_at=now(),state='disabled',oauth_gap_since=${oauthWebhookGap},
        queue_generation=queue_generation+1,revision=revision+1 WHERE id=$1`,[key]);
    });
  }
}
