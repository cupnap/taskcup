import { idSchema } from '@taskcup/shared';
import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { IncomingHttpHeaders } from 'node:http';
import { AccessService, ApiError, Database, EventBus } from '../../core';
import { reconcileNativeCommits, saveNativeRecords } from './ci-store';
import { VcsConnections } from './connections';
import { saveItems, upsertRepository } from './items';
import { deliverySchema, providerLink } from './payload';
import { adapterFor, header } from './provider';
import { enqueueSmartWork } from './smart-commands';

const invalidDelivery = () => new ApiError(400,'INVALID_INPUT','Invalid Git webhook payload or headers');
const invalidSignature = () => new ApiError(401,'VCS_SIGNATURE','Invalid Git webhook signature');
const duplicate = () => new ApiError(409,'VCS_DUPLICATE','Git webhook delivery already received');
const deliveryKeyPattern = /^[a-zA-Z0-9_{}:.-]{1,160}$/;
type DeliveryRow = {connection_id:string; received_at:string; credential_version:number; payload:unknown};

@Injectable()
export class VcsDeliveries implements OnModuleInit, OnModuleDestroy {
  private unsubscribe?: () => void;
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(EventBus) private readonly bus:EventBus,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(VcsConnections) private readonly connections:VcsConnections,
  ) {}

  onModuleInit() {
    this.unsubscribe = this.bus.subscribe(async (event,signal) => {
      if (event.type==='vcs.delivery.accepted') await this.process(event.payload.deliveryId,signal);
    },{mode:'durable',name:'vcs.delivery',fromBeginning:true,types:['vcs.delivery.accepted']});
  }
  onModuleDestroy() { this.unsubscribe?.(); }

  async accept(id:string, headers:IncomingHttpHeaders, body:unknown) {
    if (!idSchema.safeParse(id).success) throw invalidSignature();
    const config = await this.connections.config(id);
    if (!config) throw invalidSignature();
    const adapter = adapterFor(config.provider);
    if (!adapter) throw new ApiError(503,'VCS_UNAVAILABLE','Git provider is unavailable');
    const secret = await this.connections.webhookSecret(id);
    if (!secret || !adapter.verify(headers,Buffer.isBuffer(body) ? body : Buffer.alloc(0),secret)) throw invalidSignature();
    if (!Buffer.isBuffer(body) || !/^application\/json(?:\s*;|$)/i.test(header(headers,'content-type') ?? ''))
      throw new ApiError(415,'UNSUPPORTED_MEDIA_TYPE','Git webhook requires a JSON request body');
    const key = adapter.deliveryKey(headers);
    if (!key || !deliveryKeyPattern.test(key)) throw invalidDelivery();

    let payload;
    try {
      const input:unknown = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(body));
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error();
      const normalized = adapter.parse(headers,input,config.publicUrl);
      payload = normalized === null ? null : deliverySchema.parse(normalized);
      if (payload) {
        payload.repository.url = providerLink(config,payload.repository.url);
        for (const item of payload.items) item.url = providerLink(config,item.url);
      }
    } catch {
      throw invalidDelivery();
    }
    if (payload && !config.smartCommits) {
      payload.pusher = null;
      for (const item of payload.items)
        if (item.kind==='commit') { item.authorEmail = null; item.authorId = null; }
    }

    return this.db.transaction(async tx => {
      const current = await this.connections.config(id,tx.client,true);
      if (!current) throw invalidSignature();
      if (current.version !== config.version) throw invalidSignature();
      const {rows:[row]} = await tx.client.query<{id:string}>(
        `INSERT INTO vcs_deliveries(connection_id,delivery_key,status,payload,processed_at,credential_version)
         VALUES($1,$2,$3,$4,CASE WHEN $3='ignored' THEN clock_timestamp() END,$5)
         ON CONFLICT(connection_id,delivery_key) DO NOTHING RETURNING id`,
        [id,key,payload ? 'queued' : 'ignored',payload===null ? null : JSON.stringify(payload),current.version],
      );
      if (!row) throw duplicate();
      if (payload) tx.publish({type:'vcs.delivery.accepted',payload:{deliveryId:row.id}});
      return {id:row.id};
    });
  }

  private async process(id:string, signal:AbortSignal) {
    try {
      await this.db.transaction(async tx => {
        const {client} = tx;
        signal.throwIfAborted();
        const {rows:[anchor]} = await client.query<{connection_id:string}>(
          "SELECT connection_id FROM vcs_deliveries WHERE id=$1 AND status='queued'",[id]);
        if (!anchor) return;
        const config = await this.connections.config(anchor.connection_id,client,true);
        if (!config) return;
        const {rows:[delivery]} = await client.query<DeliveryRow>(
          `SELECT connection_id,received_at::text AS received_at,credential_version,payload FROM vcs_deliveries WHERE id=$1 AND status='queued' FOR UPDATE`,[id],
        );
        if (!delivery) return;
        const parsed = deliverySchema.safeParse(delivery.payload);
        if (!parsed.success) {
          await client.query(
            `UPDATE vcs_deliveries SET status='failed',error='VCS_PAYLOAD',payload=NULL,processed_at=clock_timestamp() WHERE id=$1`,[id],
          );
          return;
        }
        const repository = parsed.data.knownRepository
          ? (await client.query<{id:string}>('SELECT id FROM vcs_repositories WHERE connection_id=$1 AND external_id=$2 FOR UPDATE',
            [delivery.connection_id,parsed.data.repository.externalId])).rows[0]?.id
          : await upsertRepository(client,delivery.connection_id,parsed.data.repository);
        if (repository) await saveItems(client,repository,parsed.data.items,delivery.received_at,
          config.version===delivery.credential_version ? tx : undefined);
        let error:string | null = null;
        if (repository && config.version===delivery.credential_version) {
          if (parsed.data.devops?.length) await saveNativeRecords(tx,this.access,repository,config,parsed.data.devops);
          await reconcileNativeCommits(tx,this.access,repository,
            parsed.data.items.flatMap(item=>item.kind==='commit' ? [item.sha.toLowerCase()] : []));
          if (!config.smartCommits) parsed.data.pusher = null;
          await enqueueSmartWork(client,id,repository,config.id,config.version,config.provider,parsed.data);
        } else if (parsed.data.ranges?.length) error = 'VCS_COMMITS_INCOMPLETE';
        signal.throwIfAborted();
        await client.query(
          `UPDATE vcs_deliveries SET status='processed',error=$2,payload=NULL,processed_at=clock_timestamp() WHERE id=$1`,[id,error],
        );
      });
    } catch {
      await this.db.pool.query(
        `UPDATE vcs_deliveries SET error='VCS_PROCESSING',attempts=attempts+1,
           status=CASE WHEN attempts>=2 THEN 'failed' ELSE status END,
           payload=CASE WHEN attempts>=2 THEN NULL ELSE payload END,
           processed_at=CASE WHEN attempts>=2 THEN clock_timestamp() ELSE processed_at END
         WHERE id=$1 AND status='queued'`,[id],
      ).catch(() => undefined);
      throw Error('Git webhook processing failed');
    }
  }
}
