import {
  Controller, Get, Inject, Injectable, Put,
} from '@nestjs/common';
import {
  attachmentStorageInputSchema, attachmentStorageSettingsSchema, type AttachmentStorageSettings,
} from '@taskcup/shared';
import { randomUUID } from 'node:crypto';
import { rm, stat } from 'node:fs/promises';
import { Pool, type PoolClient } from 'pg';
import { ApiError, Database, parse, Require, wakeWorkOnCommit } from '../../core';
import { ApiBody, ApiQuery, ApiResponse } from '../../core/api-schema';
import { checkDatabaseConnection } from '../../core/database';
import { databaseStream } from '../../core/database-transport';
import {TransferWorker} from '../../core/transfer-worker';
import { siteOutbound } from '../../core/outbound';
import { outboundConfig } from '../../core/outbound-policy';
import { SecretStore } from '../secrets';
import { S3Object, type S3Credentials, type S3Store } from './attachment-s3-client';
import { AttachmentStorage } from './attachment-storage';
import { emptyIssueQuery } from './scope';

export const attachmentS3Work = 'issues.attachment-s3';
const secretReference = (reference: string) => ({namespace: 'issue-attachment-s3', reference});
const invalid = () => new ApiError(400, 'INVALID_INPUT', 'Invalid S3 storage configuration');
const uploadTimeout = (size: number) =>
  Math.min(3600000, Math.max(outboundConfig().timeoutMs, 10000 + Math.ceil(size / 1048576) * 1000));
const unavailable = () => new ApiError(503, 'ATTACHMENT_STORAGE_UNAVAILABLE', 'Attachment object storage is temporarily unavailable');
type Connection = Pick<PoolClient, 'query'>;
type Work = {
  attachment_id: string;
  store_id: string;
  state: 'pending' | 'copied' | 'delete';
  uncertain_until: string | null;
  object_key: string | null;
};
type Remote = S3Store & {size: number; object_key: string | null};
type Retired = S3Store & {object_key: string};
type StoreWithStatus = S3Store & {credentials_configured: boolean};

function publicSettings(row?: StoreWithStatus): AttachmentStorageSettings {
  if (!row) return {driver: 'local'};
  const {endpoint, region, bucket, prefix, credentials_configured: credentialsConfigured} = row;
  return {driver: 's3', endpoint, region, bucket, prefix, credentialsConfigured};
}

async function validateEndpoint(client: Connection, endpoint: string) {
  try {
    return new URL(await siteOutbound(client).check(endpoint)).origin;
  } catch {
    throw invalid();
  }
}

@Injectable()
export class AttachmentS3 extends TransferWorker {
  // Long object transfers never occupy a request or outbox connection.
  private readonly workPool = new Pool({
    stream: databaseStream(),
    connectionString: process.env.DATABASE_URL,
    max: 1,
    connectionTimeoutMillis: 3000,
    lock_timeout: 3000,
    statement_timeout: 15000,
    onConnect: checkDatabaseConnection,
  });
  private stopping?: Promise<void>;

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AttachmentStorage) private readonly storage: AttachmentStorage,
    @Inject(SecretStore) private readonly secrets: SecretStore,
  ) {
    super({busyMs: 0, idleMs: 1000, maxIdleMs: 5000, wakeOn:{db,queue:attachmentS3Work}});
    // Idle disconnects discard only the worker's connection; the next tick retries.
    this.workPool.on('error', () => undefined);
  }

  async settings(client: Connection = this.db.pool) {
    const {rows: [row]} = await client.query<StoreWithStatus>(
      `SELECT s.id,s.endpoint,s.region,s.bucket,s.prefix,
          EXISTS(SELECT 1 FROM integration_secrets k WHERE k.namespace=$1 AND k.reference=s.id::text) AS credentials_configured
       FROM issue_attachment_settings a JOIN issue_attachment_s3_stores s ON s.id=a.s3_store_id WHERE a.singleton`,
      [secretReference('').namespace],
    );
    return publicSettings(row);
  }

  async configure(input: unknown) {
    const configuration = parse(attachmentStorageInputSchema, input);
    const endpoint = configuration.driver === 's3' ? await validateEndpoint(this.db.pool, configuration.endpoint) : null;
    return this.db.transaction(async ({client}) => {
      await client.query('SELECT 1 FROM issue_attachment_settings WHERE singleton FOR UPDATE');
      if (configuration.driver === 'local') {
        await client.query('UPDATE issue_attachment_settings SET s3_store_id=NULL WHERE singleton');
        return {driver: 'local'} as const;
      }
      const {region, bucket, prefix, accessKeyId, secretAccessKey} = configuration;
      const {rows: [store]} = await client.query<{id: string}>(
        `INSERT INTO issue_attachment_s3_stores(endpoint,region,bucket,prefix) VALUES($1,$2,$3,$4)
         ON CONFLICT (endpoint,region,bucket,prefix) DO UPDATE SET endpoint=EXCLUDED.endpoint RETURNING id`,
        [endpoint, region, bucket, prefix],
      );
      const reference = secretReference(store!.id);
      if (accessKeyId && secretAccessKey) {
        await this.secrets.put(client, reference, JSON.stringify({accessKeyId, secretAccessKey}));
      } else if (!(await this.secrets.metadata(client, reference)).configured) {
        throw new ApiError(400, 'INVALID_INPUT', 'Provide credentials for this S3 storage location');
      }
      await client.query('UPDATE issue_attachment_settings SET s3_store_id=$1 WHERE singleton', [store!.id]);
      wakeWorkOnCommit(client,attachmentS3Work);
      return this.settings(client);
    });
  }

  private async location(client: Connection, id: string) {
    const {rows: [row]} = await client.query<Remote>(
      `SELECT s.id,s.endpoint,s.region,s.bucket,s.prefix,o.byte_count::float8 AS size,o.object_key
       FROM issue_attachment_s3_objects o JOIN issue_attachment_s3_stores s ON s.id=o.store_id
       WHERE o.attachment_id=$1 AND (o.state IN ('copied','ready') OR (o.state='delete' AND o.byte_count IS NOT NULL
         AND EXISTS (SELECT FROM issue_attachments ref WHERE ref.blob_id=o.attachment_id)))`, [id],
    );
    return row;
  }

  async open(id: string, signal?: AbortSignal) {
    const row = await this.location(this.db.pool, id);
    if (!row) return;
    return (await this.remote(this.db.pool, row, row.object_key ?? id)).source(row.size, signal);
  }

  async queueStatus() {
    const {rows: [row]} = await this.db.pool.query<{uploads: number; deletions: number; errors: number}>(
      `SELECT count(*) FILTER (WHERE state IN ('pending','copied'))::int AS uploads,
              count(*) FILTER (WHERE state='delete')::int AS deletions,
              count(*) FILTER (WHERE attempts>0)::int AS errors
       FROM (
         SELECT state,attempts FROM issue_attachment_s3_objects WHERE state<>'ready'
         UNION ALL SELECT 'delete',attempts FROM issue_attachment_s3_retired_objects
       ) work`,
    );
    return row!;
  }

  async rotate(id: string, oldKey: string, target: string, signal: AbortSignal) {
    return this.withWorker(async (client, connection) => {
      signal = AbortSignal.any([signal, connection]);
      const {rows:[targetBlob]} = await client.query<{id:string;state:string}>(
        `SELECT o.attachment_id AS id,o.state FROM issue_attachments a
         JOIN issue_attachment_s3_objects o ON o.attachment_id=coalesce(a.blob_id,a.id)
         WHERE a.id=$1 AND a.key_id=$2 AND (o.state='ready' OR (o.state='delete' AND o.byte_count IS NOT NULL))`,
        [id, oldKey],
      );
      if (!targetBlob) return false;
      const blobId = targetBlob.id;
      const row = await this.location(client, blobId);
      if (!row) return false;
      const previous = row.object_key ?? blobId;
      const source = await this.remote(client, row, previous);
      const staged = await this.storage.prepareRotation(blobId, signal, async () => source.source(row.size, signal));
      try {
        const {size} = await stat(staged);
        const timeout = uploadTimeout(size);
        const replacement = randomUUID();
        // Record cleanup before writing the immutable replacement. A lost
        // acknowledgment or a deletion race leaves only a durable cleanup job.
        await client.query(
          `INSERT INTO issue_attachment_s3_retired_objects(store_id,object_key,key_id,due_at)
           VALUES($1,$2,$3,clock_timestamp()+$4*interval '1 millisecond')`, [row.id, replacement, target, timeout + 30000],
        );
        const object = await this.remote(client, row, replacement);
        if (!(await object.put(staged, size, timeout, AbortSignal.any([signal, AbortSignal.timeout(timeout)])))) throw unavailable();
        signal.throwIfAborted();
        return await this.db.transaction(async ({client: tx}) => {
          const {rowCount} = await tx.query('SELECT 1 FROM issue_attachments WHERE id=$1 FOR UPDATE', [id]);
          if (!rowCount) return false;
          const {rowCount: updated} = await tx.query(
            `UPDATE issue_attachment_s3_objects SET object_key=$2,byte_count=$3,uncertain_until=NULL
             WHERE attachment_id=$1 AND state=$6 AND object_key IS NOT DISTINCT FROM $4
               AND EXISTS(SELECT 1 FROM issue_attachment_settings WHERE singleton AND rotation_target=$5)`,
            [blobId, replacement, size, row.object_key, target, targetBlob.state],
          );
          if (!updated) return false;
          await tx.query('UPDATE issue_attachments SET key_id=$2 WHERE id=$1 OR blob_id=$1', [blobId, target]);
          await tx.query('DELETE FROM issue_attachment_s3_retired_objects WHERE store_id=$1 AND object_key=$2', [row.id, replacement]);
          // Readers may still be issuing ranges against the previous object.
          await tx.query(
            `INSERT INTO issue_attachment_s3_retired_objects(store_id,object_key,key_id,due_at)
             VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`,
            [row.id, previous, oldKey],
          );
          wakeWorkOnCommit(tx,attachmentS3Work);
          return true;
        });
      } finally {
        await rm(staged, {force: true});
      }
    });
  }

  private async remote(client: Connection, store: S3Store, id: string) {
    try {
      const sealed = await this.secrets.read(client, secretReference(store.id));
      if (!sealed) throw unavailable();
      const credentials = JSON.parse(sealed) as S3Credentials;
      return new S3Object(siteOutbound(client), store, credentials, id);
    } catch {
      throw unavailable();
    }
  }

  onModuleDestroy() {
    return this.stopping ??= this.shutdown();
  }

  private async shutdown() {
    await super.onModuleDestroy();
    await this.workPool.end();
  }

  private async withWorker(work: (client: PoolClient, signal: AbortSignal) => Promise<boolean>) {
    // Serialize remote writes across replicas without a transaction around the I/O.
    const client = await this.workPool.connect();
    const connection = new AbortController();
    const disconnect = () => connection.abort();
    client.on('error', disconnect);
    client.on('end', disconnect);
    let locked = false;
    let broken = false;
    const name = attachmentS3Work;
    try {
      const {rows: [result]} = await client.query<{locked: boolean}>(
        'SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked', [name],
      );
      locked = result!.locked;
      if (!locked || this.transferSignal.aborted) return false;
      return await work(client, AbortSignal.any([this.transferSignal, connection.signal]));
    } catch {
      broken = true;
      return false;
    } finally {
      if (locked && !broken && !connection.signal.aborted) {
        try {
          await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [name]);
        } catch {
          broken = true;
        }
      }
      client.off('error', disconnect);
      client.off('end', disconnect);
      client.release(broken || connection.signal.aborted);
    }
  }

  protected async transferBatch() {
    const {rows:[next]} = await this.db.pool.query<{waitMs:number|null}>(`
      SELECT ceil((extract(epoch FROM least(
        (SELECT min(CASE WHEN o.state='delete' THEN greatest(o.due_at,o.uncertain_until) ELSE o.due_at END)
         FROM issue_attachment_s3_objects o WHERE o.state<>'ready' AND (o.state<>'delete' OR NOT EXISTS (
           SELECT FROM issue_attachments ref WHERE ref.blob_id=o.attachment_id))),
        (SELECT due_at FROM issue_attachment_s3_retired_objects ORDER BY due_at LIMIT 1)))
        -extract(epoch FROM statement_timestamp()))*1000)::float8 AS "waitMs"`);
    if (next!.waitMs===null) return false;
    if (next!.waitMs>0) return {idleUntil:next!.waitMs};
    this.limitIdle(1000);
    return this.withWorker(async (client, signal) => {
      const retired = await this.removeRetired(client, signal);
      const {rows: [job]} = await client.query<Work>(
        `SELECT attachment_id,store_id,state,object_key,
           CASE WHEN uncertain_until > now() THEN uncertain_until::text END AS uncertain_until
         FROM issue_attachment_s3_objects o
         WHERE state <> 'ready' AND due_at <= now() AND
           (state <> 'delete' OR ((uncertain_until IS NULL OR uncertain_until <= now()) AND
             NOT EXISTS (SELECT FROM issue_attachments ref WHERE ref.blob_id=o.attachment_id)))
         ORDER BY due_at,attachment_id LIMIT 1`,
      );
      if (!job) return retired;
      try {
        await this.process(client, job, signal);
      } catch {
        if (!signal.aborted) {
          await client.query(
            `UPDATE issue_attachment_s3_objects
             SET due_at=clock_timestamp()+least(300,1 << least(attempts,9))*interval '1 second',
                 attempts=least(9,attempts+1) WHERE attachment_id=$1 AND state=$2`,
            [job.attachment_id, job.state],
          );
        }
      }
      return true;
    });
  }

  private async removeRetired(client: PoolClient, signal: AbortSignal) {
    const {rows: [job]} = await client.query<Retired>(
      `SELECT s.id,s.endpoint,s.region,s.bucket,s.prefix,r.object_key
       FROM issue_attachment_s3_retired_objects r JOIN issue_attachment_s3_stores s ON s.id=r.store_id
       WHERE r.due_at<=now() ORDER BY r.due_at,r.object_key LIMIT 1`,
    );
    if (!job) return false;
    const key = [job.id, job.object_key];
    try {
      await (await this.remote(client, job, job.object_key)).remove(signal);
      await client.query('DELETE FROM issue_attachment_s3_retired_objects WHERE store_id=$1 AND object_key=$2', key);
    } catch {
      if (!signal.aborted) await client.query(
        `UPDATE issue_attachment_s3_retired_objects
         SET due_at=clock_timestamp()+least(300,1 << least(attempts,9))*interval '1 second',
             attempts=least(9,attempts+1) WHERE store_id=$1 AND object_key=$2`, key,
      );
    }
    return true;
  }

  private async process(client: PoolClient, job: Work, signal: AbortSignal) {
    const id = job.attachment_id;
    const path = this.storage.sealedPath(id);
    if (job.state === 'copied') {
      await rm(path, {force: true});
      await client.query("UPDATE issue_attachment_s3_objects SET state='ready' WHERE attachment_id=$1 AND state='copied'", [id]);
      return;
    }
    const {rows: [store]} = await client.query<S3Store>(
      'SELECT id,endpoint,region,bucket,prefix FROM issue_attachment_s3_stores WHERE id=$1', [job.store_id],
    );
    const object = await this.remote(client, store!, job.object_key ?? id);
    if (job.state === 'delete') {
      await object.remove(signal);
      await rm(path, {force: true});
      await client.query("DELETE FROM issue_attachment_s3_objects WHERE attachment_id=$1 AND state='delete'", [id]);
      return;
    }
    const {size} = await stat(path);
    const timeout = uploadTimeout(size);
    // Persist the uncertainty before sending. If the session disappears during
    // PUT, wait before deleting so a replacement worker cannot race that PUT.
    const claim = await client.query(
      `UPDATE issue_attachment_s3_objects
       SET uncertain_until=greatest(uncertain_until,clock_timestamp()+$2*interval '1 millisecond')
       WHERE attachment_id=$1 AND state='pending'`, [id, timeout + 30000],
    );
    if (!claim.rowCount) return;
    const accepted = await object.put(path, size, timeout, AbortSignal.any([signal, AbortSignal.timeout(timeout)]));
    await client.query(
      `UPDATE issue_attachment_s3_objects SET uncertain_until=$4::timestamptz,
         state=CASE WHEN state='pending' AND $2 THEN 'copied' ELSE state END,
         byte_count=CASE WHEN $2 THEN $3 ELSE byte_count END,
         due_at=CASE WHEN $2 THEN clock_timestamp() ELSE due_at END
       WHERE attachment_id=$1`, [id, accepted, size, job.uncertain_until],
    );
    if (!accepted) throw unavailable();
  }
}

@Controller('admin/attachments/storage')
@Require('issue.attachments.manage')
export class AttachmentS3Controller {
  constructor(@Inject(AttachmentS3) private readonly storage: AttachmentS3) {}

  @Get()
  @ApiResponse(attachmentStorageSettingsSchema)
  get(@ApiQuery(emptyIssueQuery) query: unknown) {
    parse(emptyIssueQuery, query);
    return this.storage.settings();
  }

  @Put()
  @ApiResponse(attachmentStorageSettingsSchema)
  update(@ApiBody(attachmentStorageInputSchema) body: unknown, @ApiQuery(emptyIssueQuery) query: unknown) {
    parse(emptyIssueQuery, query);
    return this.storage.configure(body);
  }
}
