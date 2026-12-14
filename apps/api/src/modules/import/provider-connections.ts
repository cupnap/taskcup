import {Inject, Injectable} from '@nestjs/common';
import {createHash,createHmac,timingSafeEqual} from 'node:crypto';
import {
  importConnectionInputSchema,importProviderSourcePageSchema,importProviderSourceQuerySchema,importRemoteJobInputSchema,
  type Actor,type ImportConnection,type ImportProvider,
} from '@taskcup/shared';
import {ApiError,Database,parse,type Transaction} from '../../core';
import {siteOutbound} from '../../core/outbound';
import {auditContext} from '../../core/audit';
import {clusterSigningKey} from '../../core/pagination';
import {currentQueuedActor,queueCredential,type QueuedCredential} from '../../core/queued-actor';
import {Retention} from '../../core/retention';
import {SecretStore} from '../secrets';
import {ImportJobs,type JobRow} from './jobs';
import {RemoteSnapshot} from './remote-snapshot';
import {asana,clickup,github,monday,trello,type RemoteAdapter} from './providers/remote-cloud';
import {bugzilla,fogbugz,mantis,pivotal,redmine,trac} from './providers/remote-trackers';
import {checkProviderAuth,providerAttachment,providerBase,providerHeaders,ProviderHttp,responseError,type ProviderAuth} from './providers/remote-http';
import type {Row} from './providers/fields';

type Stored = ImportConnection & {base_url:string};
type Selection = {connectionId:string;sourceId:string};
type Queryable = Pick<Transaction['client'],'query'>;
const missing = () => new ApiError(404,'NOT_FOUND','Resource not found');
const secret = (id:string) => ({namespace:'import-provider',reference:id});
const adapters:Record<ImportProvider,RemoteAdapter> = {trello,asana,monday,clickup,bugzilla,github,mantis,redmine,trac,pivotal,fogbugz};

function signature(key:string,context:string,value:string) {
  return createHmac('sha256',key).update(context).update('\0').update(value).digest('base64url');
}

function decodeCursor(cursor:string,key:string,context:string) {
  const [value,mac,...extra] = cursor.split('.');
  const provided = Buffer.from(mac ?? '');
  const expected = Buffer.from(signature(key,context,value ?? ''));
  if (!value || extra.length || provided.length!==expected.length || !timingSafeEqual(provided,expected))
    throw new ApiError(400,'INVALID_INPUT','Invalid source page cursor');
  return Buffer.from(value,'base64url').toString('utf8');
}

function encodeCursor(cursor:string,key:string,context:string) {
  const value = Buffer.from(cursor).toString('base64url');
  return value+'.'+signature(key,context,value);
}

function protectedValues(provider:ImportProvider,auth:ProviderAuth) {
  const raw = provider==='trello' && auth.account ? [auth.token,auth.account] : [auth.token];
  return [...new Set(raw.flatMap(value => [value,encodeURIComponent(value)]))];
}

function redactCredential(value:string,secrets:string[]) {
  for (const secret of secrets) {
    if (secret.length>=8) value = value.replaceAll(secret,'[credential]');
    else if (value===secret) return '[credential]';
  }
  return value;
}

function redactRow(row:Row,secrets:string[]):Row {
  function visit(value:unknown):unknown {
    if (typeof value==='string') return redactCredential(value,secrets);
    if (Array.isArray(value)) return value.map(visit);
    return value && typeof value==='object' ? redactRow(value as Row,secrets) : value;
  }
  return Object.fromEntries(Object.entries(row).map(([key,value]) => [key,visit(value)]));
}


// Browsing reports a provider that is unreachable or failing as a problem with that provider,
// not as a failure of this service.
function providerFailure(error:unknown):never {
  if (!(error instanceof ApiError) || error.getStatus() < 500) throw error;
  const {code} = (error.getResponse() as {error:{code:string}}).error;
  if (code === 'IMPORT_PROVIDER_RATE_LIMIT') throw error;
  if (code.startsWith('OUTBOUND_'))
    throw new ApiError(400,'IMPORT_PROVIDER_UNREACHABLE','The provider address could not be reached. Check the connection address');
  if (code === 'IMPORT_PROVIDER_RESPONSE') throw new ApiError(424,code,'The provider returned an invalid response');
  throw new ApiError(424,'IMPORT_PROVIDER_UNAVAILABLE','The provider is temporarily unavailable. Try again later');
}

@Injectable()
export class ImportProviderConnections {
  constructor(@Inject(Database) private readonly db:Database, @Inject(SecretStore) private readonly secrets:SecretStore,
    @Inject(ImportJobs) private readonly jobs:ImportJobs) {}

  async create(actor:Actor,projectId:string|null,body:unknown) {
    const {provider,baseUrl,...auth} = parse(importConnectionInputSchema,body);
    checkProviderAuth(provider,auth);
    const base = providerBase(provider,baseUrl);
    if (redactCredential(base,protectedValues(provider,auth)) !== base)
      throw new ApiError(400,'INVALID_INPUT','Enter a provider address without credentials');
    return this.db.transaction(async tx => {
      await this.jobs.authorize(tx,actor,projectId);
      const {rows:[connection]} = await tx.client.query<ImportConnection>(
        `INSERT INTO import_provider_connections(actor_id,project_id,taskcup_token_id,provider,base_url)
         VALUES($1,$2,$3,$4,$5) RETURNING id,provider`,[actor.id,projectId,actor.token?.id ?? null,provider,base],
      );
      await this.secrets.put(tx.client,secret(connection!.id),JSON.stringify(auth));
      const audit = auditContext.getStore();
      if (audit) audit.objectName = provider;
      return connection!;
    });
  }

  private async owned(client:Queryable,actorId:string,projectId:string|null,id:string,token?:string,lock = false,continuing = false) {
    const {rows:[connection]} = await client.query<Stored>(
      `SELECT id,provider,base_url FROM import_provider_connections
       WHERE id=$1 AND actor_id=$2 AND project_id IS NOT DISTINCT FROM $3::uuid
         AND ($4::uuid IS NULL OR taskcup_token_id=$4) AND ($5 OR expires_at>statement_timestamp()) ${lock ? 'FOR UPDATE' : ''}`,
      [id,actorId,projectId,token ?? null,continuing],
    );
    if (!connection) throw missing();
    return connection;
  }

  private async readAuth(connection:Stored) {
    const stored = await this.secrets.read(this.db.pool,secret(connection.id));
    if (!stored) throw missing();
    return JSON.parse(stored) as ProviderAuth;
  }

  private async connected(id:string,continuing:boolean) {
    const {rowCount} = await this.db.pool.query(
      'SELECT 1 FROM import_provider_connections WHERE id=$1 AND ($2 OR expires_at>statement_timestamp())',[id,continuing],
    );
    if (!rowCount) throw missing();
  }

  private client(connection:Stored,auth:ProviderAuth,scope:{actorId:string;projectId:string|null;credential:QueuedCredential},
    signal:AbortSignal,snapshot?:RemoteSnapshot) {
    return new ProviderHttp(siteOutbound(this.db.pool),connection.provider,connection.base_url,auth,signal,async () => {
      await this.connected(connection.id,Boolean(snapshot));
      const actor = await currentQueuedActor(this.db.pool,scope.actorId,scope.projectId,scope.credential);
      if (!actor) throw new ApiError(401,'UNAUTHENTICATED','Sign in required');
      await this.jobs.requireWrite(actor,scope.projectId);
    },snapshot);
  }

  async sources(actor:Actor,projectId:string|null,id:string,query:unknown) {
    const input = parse(importProviderSourceQuerySchema,query);
    await this.jobs.requireWrite(actor,projectId);
    const connection = await this.owned(this.db.pool,actor.id,projectId,id,actor.token?.id);
    const key = await clusterSigningKey(this.db);
    const context = JSON.stringify(['import.provider.sources',id,input.parent ?? null,input.limit]);
    const auth = await this.readAuth(connection);
    const http = this.client(connection,auth,{actorId:actor.id,projectId,credential:queueCredential(actor)},AbortSignal.timeout(15_000));
    const result = await adapters[connection.provider].sources(http,{...input,
      cursor:input.cursor ? decodeCursor(input.cursor,key,context) : undefined,
    }).catch(providerFailure);
    const sensitive = protectedValues(connection.provider,auth);
    if (result.next && redactCredential(result.next,sensitive) !== result.next) providerFailure(responseError());
    const output = importProviderSourcePageSchema.safeParse({items:result.items.map(item => ({...item,
      id:redactCredential(item.id,sensitive),name:redactCredential(item.name,sensitive),
    })),
      nextCursor:result.next ? encodeCursor(result.next,key,context) : null,
    });
    if (!output.success) providerFailure(responseError());
    await this.jobs.requireWrite(actor,projectId);
    return output.data;
  }

  async remove(actor:Actor,projectId:string|null,id:string) {
    return this.db.transaction(async tx => {
      await this.jobs.authorize(tx,actor,projectId);
      await this.owned(tx.client,actor.id,projectId,id,actor.token?.id,true,true);
      await tx.client.query('DELETE FROM import_provider_connections WHERE id=$1',[id]);
      return {id};
    });
  }

  async submit(actor:Actor,projectId:string|null,body:unknown) {
    const input = parse(importRemoteJobInputSchema,body);
    if (Boolean(projectId) === Boolean(input.destination)) throw new ApiError(400,'INVALID_INPUT','Select the destination project');
    await this.jobs.requireWrite(actor,projectId);
    const connection = await this.owned(this.db.pool,actor.id,projectId,input.connectionId,actor.token?.id);
    const sourceId = adapters[connection.provider].checkSource(input.sourceId);
    if (redactCredential(sourceId,protectedValues(connection.provider,await this.readAuth(connection))) !== sourceId)
      throw new ApiError(400,'IMPORT_PROVIDER_SOURCE','Select a source from the connected provider');
    const source = connection.provider === 'github' ? sourceId.toLowerCase() : sourceId;
    const namespace = createHash('sha256').update(JSON.stringify([connection.provider,connection.base_url,source])).digest('hex');
    return this.jobs.submitRemote(actor,projectId,{...input,connectionId:connection.id,sourceId,namespace});
  }

  async snapshot(job:JobRow,lease:string,signal:AbortSignal) {
    if (job.remote_checkpoint?.done) return;
    const remote = job.remote!;
    const connection = await this.owned(this.db.pool,job.actor_id,job.project_id,remote.connectionId,undefined,false,true);
    const auth = await this.readAuth(connection);
    const adapter = adapters[connection.provider];
    const source = adapter.checkSource(remote.sourceId);
    const hidden = protectedValues(connection.provider,auth);
    const {maxFileBytes} = await this.jobs.settings();
    const snapshot = new RemoteSnapshot(this.db,this.secrets,job,lease,maxFileBytes);
    const http = this.client(connection,auth,{actorId:job.actor_id,projectId:job.project_id,credential:job.credential},signal,snapshot);
    async function *redacted() {
      for await (const row of adapter.issues(http,source)) yield redactRow(row,hidden);
    }
    await snapshot.collect(redacted());
  }

  async headersForAttachment(actorId:string,projectId:string|null,remote:Selection,uri:string) {
    const connection = await this.owned(this.db.pool,actorId,projectId,remote.connectionId,undefined,false,true);
    if (!providerAttachment(connection.provider,connection.base_url,uri)) return undefined;
    return providerHeaders(connection.provider,await this.readAuth(connection));
  }
}

@Injectable()
export class ImportProviderRetention extends Retention {
  protected override readonly batchSize = 50;
  constructor(@Inject(Database) private readonly db:Database) { super(); }

  async purge() {
    const result = await this.db.pool.query(
      `WITH expired AS (SELECT c.id FROM import_provider_connections c WHERE c.expires_at<=statement_timestamp()
         AND NOT EXISTS (SELECT FROM import_jobs j WHERE j.remote IS NOT NULL AND j.remote->>'connectionId'=c.id::text
           AND j.state IN ('queued','running','ready'))
         ORDER BY c.expires_at,c.id LIMIT $1 FOR UPDATE SKIP LOCKED)
       DELETE FROM import_provider_connections c USING expired e WHERE c.id=e.id`,[this.batchSize],
    );
    return result.rowCount;
  }
}
