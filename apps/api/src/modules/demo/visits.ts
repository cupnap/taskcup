import {Inject, Injectable, type OnModuleDestroy, type OnModuleInit} from '@nestjs/common';
import {randomBytes, randomInt, randomUUID} from 'node:crypto';
import type {Actor, AppLocale} from '@taskcup/shared';
import type {Request, Response} from 'express';
import type {PoolClient} from 'pg';
import {AccessService, Database, tokenHash} from '../../core';
import {demoMode, demoSessionCookie, demoSettings} from '../../core/demo-mode';
import {demoCredential} from '../../core/demo-request-admission';
import {TransactionDeadlineExceeded} from '../../core/database';
import {ApiError} from '../../core/errors';
import {cookieOptions} from '../sessions';
import {DemoAdmission, demoAdmissionLock, demoBusy} from './admission';
import {DemoCleanup} from './cleanup';
import {demoIdentity, seedDemo} from './seed';

const keyAlphabet = '23456789ACDEFGHJKMNPQRTUVWXY';

async function insertProject(client: PoolClient, id: string, name: string, leadId: string) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const key = 'MOB' + Array.from({length:3}, () => keyAlphabet[randomInt(keyAlphabet.length)]).join('');
    const inserted = await client.query(`
      INSERT INTO projects(id,key,name,lead_id) VALUES($1,$2,$3,$4) ON CONFLICT (key) DO NOTHING`,
    [id,key,name,leadId]);
    if (inserted.rowCount) return;
  }
  throw demoBusy();
}

@Injectable()
export class DemoVisits implements OnModuleInit, OnModuleDestroy {
  private readonly settings = demoMode() ? demoSettings() : undefined;
  private readonly admission = this.settings && new DemoAdmission(this.settings);

  constructor(@Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(DemoCleanup) private readonly cleanup: DemoCleanup) {}

  async onModuleInit() {
    if (!this.settings) return;
    const origin = process.env.APP_ORIGIN;
    if (!origin || !URL.canParse(origin) || new URL(origin).origin !== origin || !/^https?:\/\//.test(origin))
      throw Error('Taskcup demo requires APP_ORIGIN to be an exact browser origin');
    if (origin.startsWith('https:') && process.env.COOKIE_SECURE === 'false')
      throw Error('Taskcup demo requires secure cookies with an HTTPS origin');
    const {rows:[state]} = await this.db.pool.query<{ordinary:boolean; projects:boolean}>(`
      SELECT EXISTS(SELECT FROM users u WHERE NOT u.anonymous_author
        AND NOT EXISTS(SELECT FROM demo_people p WHERE p.user_id=u.id)) AS ordinary,
        EXISTS(SELECT FROM projects p WHERE NOT EXISTS(SELECT FROM demo_visits v WHERE v.project_id=p.id)) AS projects`);
    if (state?.ordinary || state?.projects)
      throw Error('Taskcup demo requires a dedicated database without ordinary accounts or projects');
    const {rows} = await this.db.pool.query<{token_hash:string}>(`
      SELECT s.token_hash FROM demo_visits v JOIN sessions s ON s.user_id=v.user_id
      WHERE v.idle_expires_at>statement_timestamp() AND s.expires_at>statement_timestamp()
      LIMIT $1`,[this.settings.capacity+64]);
    for (const {token_hash} of rows) this.access.demoRequests!.remember(token_hash);
  }

  onModuleDestroy() {
    this.admission?.close();
  }

  async enter(req: Request, res: Response, locale: AppLocale) {
    const {boardId, session, reclaimed} = await this.admission!.enter(req, timeoutMs => this.create(locale, timeoutMs));
    this.access.demoRequests!.remember(tokenHash(session.secret));
    if (reclaimed) this.cleanup.wake();
    res.cookie(demoSessionCookie(),session.secret,{...cookieOptions(),sameSite:'strict',maxAge:session.maxAge});
    return {path: '/boards/' + boardId};
  }

  private async create(locale: AppLocale, timeoutMs: number) {
    const {capacity, idleSeconds, lifetimeSeconds, writes} = this.settings!;
    return this.db.transaction(async ({client}) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[demoAdmissionLock]);
      const {rows:[count]} = await client.query<{live:number; total:number}>(`
        SELECT count(*) FILTER (WHERE idle_expires_at>statement_timestamp())::int AS live,
          count(*)::int AS total FROM demo_visits`);
      // Bound the cleanup backlog even if the worker has been interrupted.
      if (count!.total >= capacity + 64) throw demoBusy();
      const reclaimed = count!.live >= capacity;
      if (reclaimed) {
        const expired = await client.query(`
          WITH candidate AS (
            SELECT user_id FROM demo_visits
            WHERE last_active_at<=statement_timestamp()-interval '8 minutes'
              AND idle_expires_at>statement_timestamp()
            ORDER BY last_active_at,user_id LIMIT 1 FOR UPDATE SKIP LOCKED
          )
          UPDATE demo_visits v SET idle_expires_at=statement_timestamp()
          FROM candidate WHERE v.user_id=candidate.user_id`);
        if (!expired.rowCount) throw demoBusy();
      }
      const userId = randomUUID();
      const projectId = randomUUID();
      const {name, project} = demoIdentity(locale);
      await client.query('INSERT INTO users(id,email,name,language_preference) VALUES($1,$2,$3,$4)',
        [userId, userId + '@demo.invalid', name, locale]);
      await insertProject(client, projectId, project, userId);
      await client.query(`
        WITH visit AS (
          INSERT INTO demo_visits(user_id,project_id,idle_expires_at,expires_at,writes_left)
          VALUES($1,$2,statement_timestamp()+least($3::int,$4::int)*interval '1 second',
              statement_timestamp()+$4::int*interval '1 second',$5) RETURNING user_id
        ), directory AS (INSERT INTO demo_people(visit_id,user_id) SELECT user_id,user_id FROM visit)
        INSERT INTO project_members(project_id,user_id,role) SELECT $2,user_id,'member' FROM visit`,
      [userId, projectId, idleSeconds, lifetimeSeconds, writes]);
      const {boardId} = await seedDemo(client, {userId, projectId, locale, now:new Date()});
      const secret = randomBytes(32).toString('hex');
      const {rows:[session]} = await client.query<{id:string}>(`
        INSERT INTO sessions(user_id, token_hash, expires_at)
        SELECT user_id,$2,expires_at FROM demo_visits WHERE user_id=$1 RETURNING id`, [userId,tokenHash(secret)]);
      return {boardId,reclaimed,session:{id:session!.id,secret,maxAge:lifetimeSeconds*1000}};
    },{timeoutMs}).catch((error: unknown) => {
      if (error instanceof TransactionDeadlineExceeded) throw demoBusy();
      throw error;
    });
  }

  session(request: Request) {
    return this.withSession(request, actor => actor);
  }

  end(request: Request) {
    return this.withSession(request, async actor => {
      await this.db.pool.query(`
        UPDATE demo_visits SET idle_expires_at=least(idle_expires_at,statement_timestamp()) WHERE user_id=$1`,
      [actor.id]);
      this.cleanup.wake();
    });
  }

  private async withSession<T>(request: Request, work: (actor: Actor) => T | Promise<T>) {
    const cookie = request.get('cookie');
    const key = demoCredential(cookie);
    if (!key) throw new ApiError(401,'UNAUTHENTICATED','Sign in required');
    const release = await this.access.demoRequests!.acquire(request,key);
    try {
      const actor = await this.access.authenticate(cookie,false);
      if (!actor) throw new ApiError(401,'UNAUTHENTICATED','Sign in required');
      return await work(actor);
    } finally { release(); }
  }
}
