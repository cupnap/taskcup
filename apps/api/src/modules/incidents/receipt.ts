import {Controller,Header,HttpCode,Inject,Injectable,Post,Req} from '@nestjs/common';
import {createHash} from 'node:crypto';
import {idSchema} from '@taskcup/shared';
import type {Request} from 'express';
import {z} from 'zod';
import {ApiError,Database,parse,SignedPublic,UnscopedParams} from '../../core';
import {ApiAdditionalResponse,ApiBody,ApiParam,ApiQuery,ApiRequestHeaders,ApiResponse} from '../../core/api-schema';
import {Retention} from '../../core/retention';
import {ecosystemProjectLimit} from '../ecosystem-jobs';
import {SecretStore} from '../secrets';
import {IncidentConnections,incidentSigningSecret} from './connections';
import {incidentDelivery,incidentProviderBody,invalidIncidentSignature} from './provider';

export const incidentAlertSecret=(id:string)=>({namespace:'incidents.receipt',reference:id});
export const incidentReceiptJob='incidents.receipt';
const empty=z.object({}).strict();
const requestUuid=/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;

@Controller('incidents/hooks')
export class IncidentHookController {
  constructor(@Inject(Database) private readonly db:Database,
    @Inject(IncidentConnections) private readonly connections:IncidentConnections,
    @Inject(SecretStore) private readonly secrets:SecretStore,
  ) {}

  @Post(':incidentConnectionId') @SignedPublic() @UnscopedParams('incidentConnectionId')
  @HttpCode(202) @Header('Cache-Control','no-store')
  @ApiRequestHeaders({
    'sentry-hook-signature':z.string().optional().describe('Sentry HMAC-SHA256 in hexadecimal'),
    'sentry-hook-timestamp':z.string().optional().describe('Sentry delivery timestamp, Unix time in seconds'),
    'sentry-hook-resource':z.string().optional().describe('Sentry webhook resource'),
    'request-id':z.string().optional().describe('Sentry delivery UUID'),
    'x-pagerduty-signature':z.string().optional().describe('PagerDuty v3 signature, v1=<hex>'),
    'x-taskcup-incident-timestamp':z.string().optional().describe('Datadog and New Relic relay, Unix time in seconds'),
    'x-taskcup-incident-signature':z.string().optional().describe('Datadog and New Relic relay, sha256=<hex> of HMAC over timestamp, period, and raw body'),
  })
  @ApiAdditionalResponse(400,401,413,415,429) @ApiResponse(z.object({accepted:z.literal(true)}))
  async receive(@Req() req:Request,@ApiParam('incidentConnectionId',idSchema) input:string,
    @ApiBody(incidentProviderBody) raw:unknown,@ApiQuery(empty) query:unknown) {
    const id=parse(idSchema,input).toLowerCase();
    parse(empty,query);
    if (!req.is('application/json')) throw new ApiError(415,'UNSUPPORTED_MEDIA_TYPE','Expected application/json');
    await this.db.transaction(async tx=>{
      const {client}=tx;
      const connection=await this.connections.read(client,id,undefined,'FOR SHARE OF c').catch((error:unknown)=>{
        if (error instanceof ApiError && error.getStatus()===404) throw invalidIncidentSignature();
        throw error;
      });
      const key=connection.enabled?await this.secrets.read(client,incidentSigningSecret(id)):null;
      if (!key) throw invalidIncidentSignature();
      const item=incidentDelivery(req,connection.provider,key,raw);
      if (!item) return;
      // Admission is independent for each project and duplicates never spend its budget.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['incidents.receipts:'+connection.projectId]);
      const requestId=req.get('request-id');
      // Remember the signed body and delivery ID together. Older senders without an ID can only identify a body.
      const identity=item.sentryIssue && requestId && requestUuid.test(requestId)
        ? `sentry:issue:${requestId.toLowerCase().replaceAll('-','')}:${item.key}`
        : item.key;
      const deliveryHash=createHash('sha256').update(identity).digest('hex');
      if ((await client.query('SELECT FROM incident_receipts WHERE connection_id=$1 AND delivery_hash=$2',[id,deliveryHash])).rowCount)
        return;
      if (item.sentryIssue) {
        // Sentry can send the same issue state under another request ID on a retry.
        const head=await client.query(`
          INSERT INTO incident_sentry_heads AS head(connection_id,external_id,fingerprint) VALUES($1,$2,decode($3,'hex'))
          ON CONFLICT(connection_id,external_id) DO UPDATE SET fingerprint=excluded.fingerprint,
            updated_at=statement_timestamp()
          WHERE head.fingerprint<>excluded.fingerprint`,[id,item.alert.externalId,item.key]);
        if (!head.rowCount) return;
      }
      const {rows:[quota]}=await client.query<{full:boolean}>(`
        SELECT count(*)>=$2::int AS full FROM incident_receipts WHERE project_id=$1 AND processed_at IS NULL`,
      [connection.projectId,ecosystemProjectLimit]);
      if (quota?.full) throw new ApiError(429,'RATE_LIMITED','The project has too many pending incident deliveries');
      const {rows:[row]}=await client.query<{id:string}>(`
        INSERT INTO incident_receipts(connection_id,project_id,connection_revision,delivery_hash)
        VALUES($1,$2,$3,$4) RETURNING id`,[id,connection.projectId,connection.deliveryRevision,deliveryHash]);
      await this.secrets.put(client,incidentAlertSecret(row!.id),JSON.stringify(item.alert));
      tx.publish({type:'incidents.receipt.ready',payload:{receiptId:row!.id}});
    });
    return {accepted:true as const};
  }
}

@Injectable()
export class IncidentReceiptRetention extends Retention {
  constructor(@Inject(Database) private readonly db:Database) {super();}

  async purge() {
    return this.db.transaction(async ({client})=>{
      const receipts=await client.query(`DELETE FROM incident_receipts WHERE id IN (
        SELECT id FROM incident_receipts WHERE received_at<statement_timestamp()-interval '30 days'
        ORDER BY received_at,id LIMIT 1000 FOR UPDATE SKIP LOCKED)`);
      const alerts=await client.query(`DELETE FROM integration_secrets WHERE namespace='incidents.receipt' AND reference IN (
        SELECT reference FROM integration_secrets s WHERE namespace='incidents.receipt'
        AND NOT EXISTS(SELECT FROM incident_receipts r WHERE r.id=s.reference::uuid)
        ORDER BY reference LIMIT 1000 FOR UPDATE SKIP LOCKED)`);
      const connections=await client.query(`DELETE FROM integration_secrets WHERE namespace IN ('incidents.signing','incidents.sentry-api') AND reference IN (
        SELECT reference FROM integration_secrets s WHERE namespace IN ('incidents.signing','incidents.sentry-api')
        AND NOT EXISTS(SELECT FROM incident_connections c WHERE c.id=s.reference::uuid)
        ORDER BY reference LIMIT 1000 FOR UPDATE SKIP LOCKED)`);
      const heads=await client.query(`DELETE FROM incident_sentry_heads WHERE (connection_id,external_id) IN (
        SELECT connection_id,external_id FROM incident_sentry_heads WHERE updated_at<statement_timestamp()-interval '30 days'
        ORDER BY updated_at,connection_id,external_id LIMIT 1000 FOR UPDATE SKIP LOCKED)`);
      const meetings=await client.query(`DELETE FROM incident_zoom_meetings WHERE id IN (
        SELECT id FROM incident_zoom_meetings WHERE state IN ('expired','cancelled','failed','scheduled')
        AND starts_at<statement_timestamp()-interval '1 year'
        ORDER BY starts_at,id LIMIT 1000 FOR UPDATE SKIP LOCKED)`);
      const zoomSecrets=await client.query(`DELETE FROM integration_secrets WHERE namespace='incidents.zoom' AND reference IN (
        SELECT reference FROM integration_secrets s WHERE namespace='incidents.zoom'
        AND NOT EXISTS(SELECT FROM incident_zoom_settings settings WHERE settings.project_id=s.reference::uuid)
        ORDER BY reference LIMIT 1000 FOR UPDATE SKIP LOCKED)`);
      const attempts=await client.query(`DELETE FROM incident_zoom_authorizations WHERE attempt_id IN (
        SELECT attempt_id FROM incident_zoom_authorizations WHERE expires_at<statement_timestamp()
        ORDER BY expires_at,attempt_id LIMIT 1000 FOR UPDATE SKIP LOCKED)`);
      const codes=await client.query(`DELETE FROM integration_secrets WHERE namespace='incidents.zoom-code' AND reference IN (
        SELECT reference FROM integration_secrets s WHERE namespace='incidents.zoom-code'
        AND NOT EXISTS(SELECT FROM incident_zoom_authorizations a WHERE a.attempt_id=s.reference::uuid)
        ORDER BY reference LIMIT 1000 FOR UPDATE SKIP LOCKED)`);
      const grants=await client.query(`DELETE FROM integration_secrets WHERE namespace='incidents.zoom-user' AND reference IN (
        SELECT reference FROM integration_secrets s WHERE namespace='incidents.zoom-user'
        AND (NOT EXISTS(SELECT FROM incident_zoom_settings z WHERE z.project_id=split_part(s.reference,':',1)::uuid)
          OR NOT EXISTS(SELECT FROM users u WHERE u.id=split_part(s.reference,':',2)::uuid AND u.deleted_at IS NULL))
        ORDER BY reference LIMIT 1000 FOR UPDATE SKIP LOCKED)`);
      return Math.max(receipts.rowCount??0,alerts.rowCount??0,heads.rowCount??0,connections.rowCount??0,meetings.rowCount??0,
        zoomSecrets.rowCount??0,attempts.rowCount??0,codes.rowCount??0,grants.rowCount??0);
    });
  }
}
