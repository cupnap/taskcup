import {enableProjectExtensionsSql} from '../../core/permission-rules';
import {actorTimeZoneSql} from '../../core/site-settings';
import {setWorkerTimeouts} from '../../core/issue-transfer';
import { ArgumentsHost, Catch, Inject, Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { tqlMessage, weekStartFor, type Actor, type AppLocale, type IndexingLanguage } from '@taskcup/shared';
import type { Response } from 'express';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool, type PoolClient } from 'pg';
import { gadgetSlots, QueryAdmission, userSlots } from './admission';
import { withQueryLocale } from './errors';
import { querySetting } from './settings';
import { ApiError, ApiFilter, Database } from '../../core';
import { withBackfillSnapshot } from '../../core/backfill-readiness';
import { checkDatabaseConnection } from '../../core/database';
import { databaseStream } from '../../core/database-transport';

class QueryBusy extends ApiError {
  constructor(language: AppLocale = 'en') {
    super(429, 'TQL_BUSY', tqlMessage('busy', language));
  }
}
@Catch(QueryBusy)
export class QueryBusyFilter extends ApiFilter {
  catch(error: QueryBusy, host: ArgumentsHost) {
    host.switchToHttp().getResponse<Response>().setHeader('Retry-After', '1');
    super.catch(error, host);
  }
}

// Nobody reads this response; the status only keeps access logs honest.
class QueryAbandoned extends ApiError {
  constructor() {
    super(499, 'CLIENT_CLOSED_REQUEST', 'The client closed the request');
  }
}

function guarded(client: PoolClient, signal?: AbortSignal): PoolClient {
  if (!signal) return client;
  return new Proxy(client, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      if (property !== 'query') return value.bind(target) as unknown;
      return (...args: unknown[]) =>
        signal.aborted ? Promise.reject(new QueryAbandoned()) : (Reflect.apply(value, target, args) as unknown);
    },
  });
}

const remoteSlotsBusy = Symbol('All user slots are held on other replicas');
const gadgetCountBudgetMs = 240;
export const gadgetLockTimeout = 150;
export type QueryWorkload = 'interactive' | 'export' | 'gadget' | 'gadget-count';
export const queryWorkMem = '32MB';
// CASE short-circuits: each transaction takes exactly one cluster-wide slot for this user.
function tryUserSlot(slots: number) {
  return 'CASE ' + Array.from(
    {length: slots}, (_, index) =>
      `WHEN pg_try_advisory_xact_lock(hashtextextended('taskcup:tql:${slots - index}:'||$1::text,0)) THEN true`,
  ).join(' ') + ' ELSE false END';
}
const foregroundSlot = tryUserSlot(userSlots);
const gadgetSlot = tryUserSlot(gadgetSlots);

@Injectable()
export class QueryExecution implements OnApplicationShutdown {
  private readonly capacity = querySetting('QUERY_POOL_SIZE', 5);
  private readonly admission = new QueryAdmission(this.capacity);
  private readonly pool = new Pool({
    stream: databaseStream(),
    connectionString: process.env.DATABASE_URL,
    max: this.capacity,
    connectionTimeoutMillis: 1000,
    options: '-c jit=off -c work_mem=' + queryWorkMem,
    application_name: 'taskcup-tql',
    onConnect: async client => {
      await checkDatabaseConnection(client);
      await client.query('SELECT ' + enableProjectExtensionsSql);
    },
  });

  constructor(@Inject(Database) private readonly db: Database) {
    this.pool.on('error', (error: Error) => Logger.warn(error.message, 'QueryExecution'));
  }

  diagnostics() {
    return {name:'tql' as const,size:this.pool.totalCount,idle:this.pool.idleCount,
      used:this.pool.totalCount-this.pool.idleCount,waiting:this.pool.waitingCount+this.admission.waitingCount(),capacity:this.capacity};
  }

  async run<T>(
    actor: Actor,
    work: (client: PoolClient) => Promise<T>,
    kind: QueryWorkload = 'interactive',
    signal?: AbortSignal,
  ): Promise<T> {
    const deadline = performance.now() + querySetting('QUERY_WAIT_TIMEOUT_MS', 5000);
    const gadget = kind === 'gadget' || kind === 'gadget-count';
    while (await this.admission.acquire(actor.id, deadline, signal, gadget)) {
      try {
        const result = await withBackfillSnapshot(() => this.transaction(actor, work, kind, signal));
        if (result !== remoteSlotsBusy) return result;
      } finally {
        this.admission.release(actor.id, gadget);
      }
      // Other replicas release their advisory locks at COMMIT. Rejoin the local queue
      // after a short backoff, holding neither a connection nor a replica slot.
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      await delay(Math.min(25, Math.ceil(remaining)), undefined, { signal }).catch(() => undefined);
    }
    if (signal?.aborted) throw new QueryAbandoned();
    throw new QueryBusy(actor.language);
  }

  private async transaction<T>(
    actor: Actor,
    work: (client: PoolClient) => Promise<T>,
    kind: QueryWorkload,
    signal?: AbortSignal,
  ): Promise<T | typeof remoteSlotsBusy> {
    const gadget = kind === 'gadget' || kind === 'gadget-count';
    const queryTimeout = querySetting('QUERY_TIMEOUT_MS', 2000, 5000);
    const statement = kind === 'export' ? 2000 : kind === 'gadget-count' ? Math.min(queryTimeout, gadgetCountBudgetMs) : queryTimeout;
    const budget = kind === 'export' ? querySetting('QUERY_EXPORT_TIMEOUT_MS', 60_000) : statement;
    const client = await this.pool.connect();
    let broken = false;
    let disconnectCode: string | undefined;
    let language: AppLocale = actor.language ?? 'en';
    let diagnostics: Record<string, string> | null = null;
    const disconnected = (error: Error & { code?: string }) => {
      broken = true;
      disconnectCode ??= error.code;
    };
    client.on('error', disconnected);
    let pid: number | undefined;
    let cancelled: Promise<unknown> | undefined;
    // The connection is discarded afterwards, so its locks and snapshot end with the backend.
    const cancel = () => {
      broken = true;
      if (pid !== undefined)
        cancelled = this.db.pool
          .query('SELECT pg_cancel_backend($1)', [pid])
          .catch((error: Error) => Logger.warn(error.message, 'QueryExecution'));
    };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const session = await client.query<{ pid: number }>(
        "SELECT pg_backend_pid() AS pid,set_config('statement_timeout',$1,false),set_config('transaction_timeout',$2,false)",
        [String(statement), String(budget)],
      );
      pid = session.rows[0]!.pid;
      if (signal?.aborted) throw new QueryAbandoned();
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      if (gadget) await setWorkerTimeouts(client, gadgetLockTimeout);
      const selectedLanguage = "coalesce($2::text,localization_user_language(coalesce(u.language_preference,u.language),u.language_inherited))";
      const { rows } = await client.query<{
        admitted: boolean; language: AppLocale; diagnostics: Record<string, string> | null; weekStart: string;
        zone: string; instant: string;
        indexingLanguage: IndexingLanguage;
      }>(
        `SELECT ${selectedLanguage} AS language,set_config('TimeZone',${actorTimeZoneSql('u.time_zone')},true) AS zone,
          now()::text AS instant,
          coalesce(u.regional_formats,admin_site_setting('regionalFormats'))->>'firstDayOfWeek' AS "weekStart",
          localization_server_pack(${selectedLanguage},'query') AS diagnostics,${gadget ? gadgetSlot : foregroundSlot} AS admitted,
          (SELECT active FROM query_index_language WHERE singleton) AS "indexingLanguage"
        FROM users u WHERE u.id=$1::uuid`,
        [actor.id, actor.language ?? null],
      );
      const profile = rows[0];
      if (!profile) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in required');
      language = profile.language;
      diagnostics = profile.diagnostics;
      if (!profile.admitted) {
        await client.query('ROLLBACK');
        return remoteSlotsBusy;
      }
      const day = profile.weekStart;
      const weekStart = weekStartFor(language, /^[0-6]$/.test(day) ? Number(day) : 'locale');
      const {instant, zone, indexingLanguage} = profile;
      const result = await withQueryLocale({locale: language, weekStart, diagnostics, indexingLanguage, calendar: {instant, zone}},
        () => work(guarded(client, signal)));
      await client.query('COMMIT');
      return result;
    } catch (error) {
      if (signal?.aborted) throw new QueryAbandoned();
      if (!broken) {
        try {
          await client.query('ROLLBACK');
        } catch {
          broken = true;
        }
      }
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      if (gadget && code === '55P03')
        throw new ApiError(503, 'TQL_LOCK_TIMEOUT', 'The query could not acquire a database lock');
      if (code === '57014' || code === '25P04' || disconnectCode === '25P04')
        throw new ApiError(422, 'TQL_TIMEOUT', tqlMessage('timeout', language, '', diagnostics?.['query.diagnostic.timeout']));
      throw error;
    } finally {
      signal?.removeEventListener('abort', cancel);
      // A late cancel must never reach a statement of the connection's next owner.
      await cancelled;
      client.off('error', disconnected);
      client.release(broken);
    }
  }

  onApplicationShutdown() {
    return this.pool.end();
  }
}
