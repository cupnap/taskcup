import { Controller, Get, Header, HttpCode, Inject, Post, Req } from '@nestjs/common';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { idSchema, pageResultSchema, pageSchema, pluginKeySchema, pluginRuntimeJobSchema, pluginRuntimeMetricsSchema,
  pluginRuntimePayloadSchema, pluginRuntimeReceiptSchema, pluginWebTriggerSchema, pluginWebTriggerSignaturePattern,
  pluginWebTriggerSignatureSchema, pluginWebTriggerBodyLimit, pluginWebTriggerTokenSchema,
  pluginWebTriggerUrlInputSchema, pluginWebTriggerUrlSchema, pluginWorkflowUsageSchema } from '@taskcup/shared';
import { z } from 'zod';
import type { Request } from 'express';
import type { PoolClient } from 'pg';
import { AccessService, ApiError, Database, notFound, parse, Require, SignedPublic, tokenHash, UnscopedParams, type ActorRequest } from '../../core';
import { ApiBody, ApiBodyMediaType, ApiParam, ApiQuery, ApiRequestHeaders, ApiResponse } from '../../core/api-schema';
import { queryPage } from '../../core/pagination';
import { activeRuntimeInstallation, insertRuntimeJob, runtimePath, runtimePayload, type RuntimeInstallation } from '../../core/plugin-runtime';
import { pluginSigningKey } from '../../core/plugin-signing';
import { siteBaseUrl } from '../../core/site-settings';
import { requireLiveMutationToken } from '../../core/token-admission';
import { PluginService, signingRef } from './service';

async function provisionUrl(client:PoolClient,app:RuntimeInstallation|undefined,key:string,rotate:boolean|undefined) {
  if (!app || !runtimePath(app.manifest,'web',key)) throw notFound();
  const token=randomBytes(32).toString('base64url');
  const {rowCount}=await client.query(`
    INSERT INTO plugin_web_trigger_urls(installation_id,trigger_key,token_hash) VALUES($1,$2,$3)
    ON CONFLICT(installation_id,trigger_key) DO UPDATE SET token_hash=excluded.token_hash WHERE $4`,
    [app.id,key,tokenHash(token),rotate===true]);
  if (!rowCount) throw new ApiError(409,'PLUGIN_TRIGGER_URL_EXISTS','This trigger already has a URL. Rotate it to obtain a new one.');
  return {url:new URL('/api/plugins/web/'+token,await siteBaseUrl(client)).href};
}

@Controller('plugins')
export class PluginTriggers {
  constructor(@Inject(Database) private readonly db:Database,@Inject(PluginService) private readonly plugins:PluginService) {}

  @Post('queues/:queueKey') @UnscopedParams('queueKey') @Require('plugins.runtime.enqueue') @HttpCode(202)
  @ApiResponse(pluginRuntimeReceiptSchema)
  enqueue(@Req() req:ActorRequest,@ApiParam('queueKey',pluginKeySchema) raw:string,@ApiBody(pluginRuntimePayloadSchema) body:unknown) {
    const key=parse(pluginKeySchema,raw);
    const data=parse(pluginRuntimePayloadSchema,body);
    const payload=runtimePayload(data.payload);
    const credential=req.actor.token;
    if (!credential?.pluginInstallationId) throw new ApiError(403,'FORBIDDEN','Plugin credential required');
    const installationId=credential.pluginInstallationId;
    return this.db.transaction(async tx=>{
      const app=await activeRuntimeInstallation(tx.client,installationId,undefined,credential.id);
      if (!app || !runtimePath(app.manifest,'queues',key)) throw notFound();
      return insertRuntimeJob(tx,app,{kind:'queues',moduleKey:key,payload,requestKey:data.requestId?.toLowerCase()});
    });
  }

  @Post('web-urls/:triggerKey') @UnscopedParams('triggerKey') @Require('plugins.runtime.webUrl')
  @Header('Cache-Control','no-store') @ApiResponse(pluginWebTriggerUrlSchema)
  provision(@Req() req:ActorRequest,@ApiParam('triggerKey',pluginKeySchema) raw:string,@ApiBody(pluginWebTriggerUrlInputSchema) body:unknown) {
    const key=parse(pluginKeySchema,raw);
    const {rotate,expectedVersion}=parse(pluginWebTriggerUrlInputSchema,body);
    const credential=req.actor.token;
    if (!credential?.pluginInstallationId) throw new ApiError(403,'FORBIDDEN','Plugin credential required');
    return this.db.transaction(async ({client})=>{
      const app=await activeRuntimeInstallation(client,credential.pluginInstallationId!,undefined,credential.id);
      if (app && expectedVersion && app.manifest.version!==expectedVersion)
        throw new ApiError(409,'PLUGIN_CHANGED','Plugin installation changed');
      return provisionUrl(client,app,key,rotate);
    });
  }

  @Post('web/:triggerToken') @UnscopedParams('triggerToken') @SignedPublic() @HttpCode(202)
  @ApiBodyMediaType('application/octet-stream') @ApiResponse(pluginRuntimeReceiptSchema)
  @ApiRequestHeaders({'X-Taskcup-Signature':z.string().regex(pluginWebTriggerSignaturePattern).optional()})
  callUrl(@Req() req:Request,@ApiParam('triggerToken',pluginWebTriggerTokenSchema) raw:string,
    @ApiBody(z.string().max(pluginWebTriggerBodyLimit)) body:unknown) {
    const hash=tokenHash(parse(pluginWebTriggerTokenSchema,raw));
    const bytes=Buffer.isBuffer(body)?body:Buffer.alloc(0);
    if (bytes.length>pluginWebTriggerBodyLimit) throw new ApiError(413,'PLUGIN_RUNTIME_SIZE','The web trigger body exceeds 8 KiB');
    return this.db.transaction(async tx=>{
      const find=()=>tx.client.query<{installation_id:string;trigger_key:string}>(
        'SELECT installation_id,trigger_key FROM plugin_web_trigger_urls WHERE token_hash=$1',[hash]);
      const {rows:[target]}=await find();
      if (!target) throw notFound();
      const app=await activeRuntimeInstallation(tx.client,target.installation_id);
      if (app?.manifest.kind!=='remote' || !(await find()).rowCount) throw notFound();
      const trigger=app.manifest.triggers?.web?.find(entry=>entry.key===target.trigger_key);
      if (!trigger) throw notFound();
      let requestKey:string|undefined;
      if (trigger.verification==='hmac') {
        const signature=pluginWebTriggerSignaturePattern.exec(req.get('x-taskcup-signature')??'');
        if (!signature || Math.abs(Math.floor(Date.now()/1000)-Number(signature[1]))>300) throw notFound();
        const secret=await this.plugins.secrets.read(tx.client,signingRef(app.id));
        if (!secret) throw notFound();
        const mac=createHmac('sha256',pluginSigningKey(secret,'web-trigger')).update(signature[1]+'.').update(bytes).digest();
        if (!timingSafeEqual(mac,Buffer.from(signature[2]!,'hex'))) throw notFound();
        // The signature covers the stamp and the body. A replay in the window returns the first receipt.
        requestKey=mac.toString('hex');
      }
      const headers=Object.fromEntries(['content-type',...(trigger.headers??[])].flatMap(name=>{
        const value=req.get(name);
        return value===undefined?[]:[[name,value]];
      }));
      const text=bytes.toString('utf8');
      const payload=Buffer.from(text).equals(bytes)?{body:text,headers}:{body:bytes.toString('base64'),encoding:'base64',headers};
      return insertRuntimeJob(tx,app,{kind:'web',moduleKey:trigger.key,payload:runtimePayload(payload),requestKey});
    });
  }

  @Post('triggers/:installationId/:triggerKey') @UnscopedParams('installationId','triggerKey') @SignedPublic() @HttpCode(202)
  @ApiResponse(pluginRuntimeReceiptSchema)
  @ApiRequestHeaders({'X-Taskcup-Signature':pluginWebTriggerSignatureSchema})
  async web(@Req() req:Request,@ApiParam('installationId',idSchema) rawId:string,@ApiParam('triggerKey',pluginKeySchema) rawKey:string,
    @ApiBody(pluginWebTriggerSchema) body:unknown) {
    const id=parse(idSchema,rawId).toLowerCase(), key=parse(pluginKeySchema,rawKey);
    const data=parse(pluginWebTriggerSchema,body);
    const signature=pluginWebTriggerSignaturePattern.exec(req.get('x-taskcup-signature')??'');
    if (!signature || Math.abs(Math.floor(Date.now()/1000)-Number(signature[1]))>300) throw notFound();
    const secret=await this.plugins.secrets.read(this.db.pool,signingRef(id));
    if (!secret) throw notFound();
    const mac=createHmac('sha256',pluginSigningKey(secret,'web-trigger'))
      .update(signature[1]+'.'+JSON.stringify([id,key,data.requestId,data.payload])).digest();
    if (!timingSafeEqual(mac,Buffer.from(signature[2]!,'hex'))) throw notFound();
    let decoded:unknown;
    try {decoded=JSON.parse(data.payload);}
    catch {throw new ApiError(400,'INVALID_INPUT','The trigger payload must be valid JSON');}
    const payload=runtimePayload(parse(pluginRuntimePayloadSchema,{payload:decoded}).payload);
    return this.db.transaction(async tx=>{
      const app=await activeRuntimeInstallation(tx.client,id);
      if (!app || !runtimePath(app.manifest,'web',key)) throw notFound();
      return insertRuntimeJob(tx,app,{kind:'web',moduleKey:key,payload,requestKey:data.requestId.toLowerCase()});
    });
  }
}

@Controller('admin/plugins')
@Require('plugins.configure')
export class PluginRuntimeAdmin {
  constructor(@Inject(PluginService) private readonly plugins:PluginService,
    @Inject(AccessService) private readonly access:AccessService) {}

  private async installation(req:ActorRequest,key:string,client:Pick<PoolClient,'query'>=this.plugins.db.pool) {
    const scope=await this.plugins.adminFilter(req.actor,client);
    const filter=`SELECT p.id FROM plugin_installations p WHERE ${scope.sql} AND p.key=$${scope.values.length+1}`;
    const values=[...scope.values,key];
    const {rows:[app]}=await client.query<{id:string}>(filter,values);
    if (!app) throw notFound();
    return app.id;
  }

  @Post(':pluginKey/web-urls/:triggerKey') @UnscopedParams('pluginKey','triggerKey')
  @Header('Cache-Control','no-store') @ApiResponse(pluginWebTriggerUrlSchema)
  adminProvision(@Req() req:ActorRequest,@ApiParam('pluginKey',pluginKeySchema) deployment:string,
    @ApiParam('triggerKey',pluginKeySchema) raw:string,@ApiBody(pluginWebTriggerUrlInputSchema) body:unknown) {
    const plugin=parse(pluginKeySchema,deployment), key=parse(pluginKeySchema,raw);
    const {rotate,expectedVersion}=parse(pluginWebTriggerUrlInputSchema,body);
    return this.plugins.db.transaction(async ({client})=>{
      const id=await this.installation(req,plugin,client);
      const app=await activeRuntimeInstallation(client,id);
      await requireLiveMutationToken(client,req.actor);
      if (app && expectedVersion && app.manifest.version!==expectedVersion)
        throw new ApiError(409,'PLUGIN_CHANGED','Plugin installation changed');
      return provisionUrl(client,app,key,rotate);
    });
  }

  @Get(':pluginKey/workflow-usage') @UnscopedParams('pluginKey') @ApiResponse(pageResultSchema(pluginWorkflowUsageSchema))
  async workflowUsage(@Req() req:ActorRequest,@ApiParam('pluginKey',pluginKeySchema) raw:string,@ApiQuery(pageSchema) query:unknown) {
    const key=parse(pluginKeySchema,raw);
    const page=parse(pageSchema,query);
    const id=await this.installation(req,key);
    const visible=this.access.accessibleProjects(req.actor,'workflow.manage','read');
    const shared=await this.access.can(req.actor,'workflow.admin',{},this.plugins.db.pool,'read');
    const n=visible.values.length;
    return queryPage(this.plugins.db,{sql:`
      WITH schemes AS (
        SELECT w.project_id AS id,p.name,w.project_id,w.live,w.draft
        FROM (${visible.sql}) v JOIN projects p ON p.id=v.id
        JOIN workflow_schemes w ON w.project_id=v.id
        WHERE w.shared_scheme_id IS NULL
        UNION ALL
        SELECT s.id,s.name,NULL,s.live,s.draft FROM shared_workflow_schemes s WHERE $${n+1}::boolean
      )
      SELECT s.id||':'||(flow->>'id')||':'||definition.draft AS id,
        flow->>'name' AS "workflowName",s.name AS "schemeName",s.project_id AS "projectId",definition.draft
      FROM schemes s CROSS JOIN LATERAL (VALUES(s.live,false),(s.draft,true)) definition(graph,draft)
      CROSS JOIN LATERAL jsonb_array_elements(definition.graph->'workflows') flow
      WHERE jsonb_path_exists(flow,'$.transitions[*].*[*] ? (@.pluginKey == $key)',
        jsonb_build_object('key',$${n+2}::text))`,
      values:[...visible.values,shared,key],cursorContext:'plugins.workflow-usage:'+id},
    page,{keys:[{column:'schemeName'},{column:'workflowName'}],id:{column:'id'}});
  }

  @Get(':pluginKey/runs') @UnscopedParams('pluginKey') @ApiResponse(pageResultSchema(pluginRuntimeJobSchema))
  async list(@Req() req:ActorRequest,@ApiParam('pluginKey',pluginKeySchema) raw:string,@ApiQuery(pageSchema) query:unknown) {
    const key=parse(pluginKeySchema,raw);
    const page=parse(pageSchema,query);
    const id=await this.installation(req,key);
    return queryPage(this.plugins.db,{sql:`
      SELECT id,kind,module_key AS "moduleKey",state,attempts,created_at AS "createdAt",
        finished_at AS "finishedAt",error_code AS "errorCode"
      FROM plugin_runtime_jobs WHERE installation_id=$1`,values:[id],cursorContext:'plugins.runtime:'+id,tupleCursor:true},
    page,{keys:[{column:'createdAt',direction:'desc'}],id:{column:'id',direction:'desc'}});
  }

  @Get(':pluginKey/runs/metrics') @UnscopedParams('pluginKey') @ApiResponse(pluginRuntimeMetricsSchema)
  async metrics(@Req() req:ActorRequest,@ApiParam('pluginKey',pluginKeySchema) raw:string) {
    const id=await this.installation(req,parse(pluginKeySchema,raw));
    const {rows:[counts]}=await this.plugins.db.pool.query(`
      SELECT coalesce(sum(jobs) FILTER (WHERE state='done'),0)::int AS done,
        coalesce(sum(jobs) FILTER (WHERE state='failed'),0)::int AS failed,
        coalesce(sum(jobs) FILTER (WHERE state='cancelled'),0)::int AS cancelled,
        coalesce(sum(attempts),0)::int AS attempts
      FROM plugin_runtime_hourly WHERE installation_id=$1
        AND hour>date_bin(interval '1 hour',now(),'2000-01-01 UTC'::timestamptz)-interval '24 hours'`,[id]);
    return counts;
  }
}
