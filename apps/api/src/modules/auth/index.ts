import { ApiAdditionalResponse, ApiBody, ApiResponse } from '../../core/api-schema';
import {
  Controller,
  Get,
  Header,
  HttpCode,
  Inject,
  Injectable,
  Module,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { verify } from 'argon2';
import {z} from 'zod';
import { hash, randomBytes, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {taskcupUnion,
  captchaChallengeSchema,
  captchaRequestSchema,
  emailSchema,
  factorLoginStepSchema,
  loginSchema,
  passwordSchema,
  passkeyLoginResultSchema,
  setupSchema,
  securityPasswordRenewSchema,
  tokenSchema,
  webSetupSchema,
  type Actor,
  type User,
} from '@taskcup/shared';
import {
  ApiError,
  Database,
  parse,
  Public,
  Require,
  SessionOnly,
  sessionCookie,
  tokenHash,
  type ActorRequest,
} from '../../core';
import {
  cookieOptions,
  finishAccountLogin,
  hashPassword,
  installPassword,
  resetBudget,
  securityPolicy,
  revokeSessions,
  Sessions,
  SessionsModule,
  validatePassword,
  writeSessionCookie,
} from '../sessions';
import {
  adminMutationLock,
  checkTimeZone,
  invalidCredentials,
  profileColumns,
  Users,
  UsersModule,
} from '../users';

import { appendAudit, clientFamily } from '../../core/audit';
import { auditSignInFailure } from '../audit';
import { clientAddress } from '../../core/client-address';
import {initializeSiteLanguage} from '../../core/setup-language';
import {admitLoginStep, loginAddressHash, LoginIpAdmission, recoverLoginIp, type LoginRequest} from '../../core/login-admission';
import {consumeLoginProof, issueLoginProof, loginProofBits} from './login-proof';
import {MfaFactors, MfaModule, resetAccountFactors} from '../mfa';
import {DirectoryAuthentication,bindDirectoryFactor,directoryPasswordTimeoutMs,featureModule as DirectorySyncModule} from '../directory-sync';

type SetupRequest = {ip:string; userAgent:string};
function configuredSetupCode() {
  const parsed = tokenSchema.safeParse(process.env.TASKCUP_SETUP_CODE);
  return parsed.success ? parsed.data : undefined;
}

export async function createFirstAdmin(db: Database, body: unknown, request?: SetupRequest) {
  const { email, name, password, language } = parse(setupSchema, body);
  return db.transaction(async (tx) => {
    const {client} = tx;
    await client.query('SELECT pg_advisory_xact_lock($1)', [adminMutationLock]);
    if ((await client.query('SELECT 1 FROM users WHERE NOT anonymous_author LIMIT 1')).rowCount) {
      throw new ApiError(409, 'SETUP_COMPLETE', 'Initial setup is complete');
    }
    await validatePassword(tx, password);
    await initializeSiteLanguage(client, language ?? 'en');
    const result = await client.query<User>(
      'INSERT INTO users (email,name,password_hash,sysadmin) VALUES ($1,$2,$3,true) RETURNING ' +
        profileColumns,
      [email, name, await hashPassword(password)],
    );
    const admin = result.rows[0]!;
    await appendAudit(client, admin, {
      via:'system',actorId:null,credentialId:null,action:'admin.users.manage',projectId:null,objectId:admin.id,
      ip:request?.ip ?? null,userAgent:clientFamily(request?.userAgent),
      details:request ? {method:'POST',route:'/auth/setup'} : {method:'CLI',route:'create-admin'},
    });
    return admin;
  });
}

const passwordPairLimit = 5;

function loginEmailBucket(email: string) {
  return 'email:' + tokenHash(email);
}

export async function resetAdminPassword(
  db: Database,
  rawEmail: unknown,
  rawPassword: unknown,
  resetMfa = false,
  ssoRecovery = false,
) {
  const email = parse(emailSchema, rawEmail);
  const password = parse(passwordSchema, rawPassword);
  return db.transaction(async (tx) => {
    const result = await tx.client.query<{ id: string; email: string }>(
      "SELECT id,email FROM users WHERE email=$1 AND sysadmin AND status='active' AND NOT service_account FOR UPDATE",
      [email],
    );
    const admin = result.rows[0];
    if (!admin)
      throw new ApiError(404, 'NOT_FOUND', 'Active administrator not found');
    await installPassword(tx, admin.id, password);
    if (ssoRecovery) {
      await tx.client.query("UPDATE users SET sso_recovery_until=statement_timestamp()+interval '15 minutes' WHERE id=$1",[admin.id]);
      await appendAudit(tx.client,admin,{via:'system',actorId:null,credentialId:null,action:'sso.manage',projectId:null,
        objectId:admin.id,ip:null,userAgent:'other',details:{method:'CLI',route:'reset-password --sso-recovery'}});
    }
    if (resetMfa) await resetAccountFactors(tx, admin.id);
    await tx.client.query('DELETE FROM account_links WHERE user_id=$1', [
      admin.id,
    ]);
    if (!resetMfa) await resetBudget(tx.client,'password',admin.id);
    await revokeSessions(tx, admin.id);
    const prefix = loginEmailBucket(email);
    await tx.client.query(
      'DELETE FROM login_limits WHERE bucket=$1 OR starts_with(bucket,$2)',
      [prefix, prefix + ':'],
    );
    await appendAudit(tx.client, admin, {
      via:'system',actorId:null,credentialId:null,action:'admin.users.manage',projectId:null,objectId:admin.id,
      ip:null,userAgent:'other',details:{method:'CLI',route:'reset-password'},
    });
    if (resetMfa) await appendAudit(tx.client, admin, {
      via:'system',actorId:null,credentialId:null,action:'admin.users.manage',projectId:null,objectId:admin.id,
      ip:null,userAgent:'other',details:{method:'CLI',route:'reset-password --reset-mfa'},
    });
    return admin;
  });
}

@Injectable()
class LoginService {
  // Unknown emails perform the same Argon2 verification as existing accounts.
  private readonly dummyHash = hashPassword(randomBytes(32).toString('hex'));
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(Users) private readonly users: Users,
    @Inject(Sessions) private readonly sessions: Sessions,
    @Inject(MfaFactors) private readonly factors: MfaFactors,
    @Inject(DirectoryAuthentication) private readonly directories:DirectoryAuthentication,
  ) {}

  async setupStatus(request:Request) {
    const {rows:[status]}=await this.db.pool.query<{required:boolean; visitorId:string|null}>(`
      SELECT NOT EXISTS(SELECT FROM users WHERE NOT anonymous_author) AS required,
        (SELECT id FROM users WHERE anonymous_author AND (SELECT anonymous FROM policy_settings)) AS "visitorId"`);
    const credential=request.get('authorization')!==undefined || request.get('cookie')?.split(';')
      .some(part=>part.trim().startsWith(sessionCookie+'='));
    return {required:status!.required,webSetupEnabled:status!.required && configuredSetupCode() !== undefined,
      ...(!credential && status!.visitorId ? {visitorId:status!.visitorId} : {})};
  }
  async setup(body: unknown, request: Request) {
    const code = configuredSetupCode();
    if (!code) throw new ApiError(403, 'SETUP_DISABLED', 'Web setup is disabled. Create the first administrator from the command line.');
    await admitLoginStep(this.db.pool, request, 'setup', 10, 'Too many security verification attempts');
    const candidate = body && typeof body === 'object' && 'setupCode' in body && typeof body.setupCode === 'string'
      ? body.setupCode : '';
    if (!timingSafeEqual(hash('sha256', code, 'buffer'), hash('sha256', candidate, 'buffer')))
      throw new ApiError(403, 'SETUP_CODE_INVALID', 'Enter a valid setup code.');
    const {setupCode: _setupCode, ...account} = parse(webSetupSchema, body);
    return createFirstAdmin(this.db, account, {ip:await clientAddress(request),userAgent:request.get('user-agent') ?? ''});
  }

  async getSessionPolicy() {
    const {rememberDays} = await securityPolicy(this.db.pool);
    return {rememberEnabled: rememberDays > 0};
  }

  captcha(body: unknown, ip: string) {
    const {email} = parse(captchaRequestSchema, body);
    const bucket = loginEmailBucket(email);
    const address = loginAddressHash(ip);
    return issueLoginProof(this.db, {bucket, address}, {pair: bucket + ':' + address, address: 'ip:' + address});
  }

  async renew(body: unknown, ipLimit:ApiError|undefined) {
    const {ticket,password} = parse(securityPasswordRenewSchema, body);
    await this.db.transaction(async tx => {
      const digest = tokenHash(ticket);
      const {rows: [account]} = await tx.client.query<{id:string;sysadmin:boolean}>(`
        SELECT u.id,u.sysadmin FROM users u JOIN account_password_renewals r ON r.user_id=u.id
        WHERE r.token_hash=$1 AND r.expires_at>statement_timestamp() AND u.status='active'
          AND NOT u.service_account AND u.session_generation=r.session_generation FOR UPDATE OF u`, [digest]);
      if (!account || !(await tx.client.query(
        'DELETE FROM account_password_renewals WHERE token_hash=$1 AND expires_at>statement_timestamp()', [digest],
      )).rowCount)
        throw new ApiError(404, 'LINK_INVALID', 'Password renewal request is invalid or expired');
      if (ipLimit && !account.sysadmin) throw ipLimit;
      await installPassword(tx, account.id, password);
      await tx.client.query('DELETE FROM account_links WHERE user_id=$1', [account.id]);
      await this.sessions.revoke(tx, account.id);
    });
  }

  async login(body: unknown, ip: string, ipLimit:ApiError|undefined, userAgent?: string) {
    const { email, password, timeZone, remember, captcha } = parse(loginSchema, body);
    const accountBucket = loginEmailBucket(email);
    const address = loginAddressHash(ip);
    const pairBucket = accountBucket + ':' + address;
    const addressBucket = 'ip:' + address;
    const buckets = [
      { key: addressBucket, limit: 30 },
      { key: pairBucket, limit: passwordPairLimit },
      { key: accountBucket, limit: null },
    ];
    // Reserve attempts before verification so concurrent sign-ins share a budget.
    const reservation = await this.db.transaction(async tx => {
      const {client} = tx;
      const {captchaAfter} = await securityPolicy(client);
      await client.query('DELETE FROM login_limits WHERE expires_at<=now()');
      const expires: Date[] = [];
      let delayMs = 0;
      let captchaNeeded = false;
      const attempts = new Map<string, number>();
      for (const { key, limit } of buckets) {
        const result = await client.query<{
          attempts: number;
          expires_at: Date;
        }>(
          `INSERT INTO login_limits(bucket,attempts,expires_at)
           VALUES ($1,1,date_trunc('milliseconds',now())+interval '15 minutes')
           ON CONFLICT(bucket) DO UPDATE SET attempts=least(login_limits.attempts+1,1000)
           RETURNING attempts,expires_at`,
          [key],
        );
        const row = result.rows[0]!;
        attempts.set(key, row.attempts);
        const accountLimit = key === pairBucket || key === accountBucket;
        if (captchaAfter && accountLimit && row.attempts > captchaAfter) captchaNeeded = true;
        if (limit !== null && row.attempts > limit) {
          return {
            limited: true as const,
            retryAfter: Math.max(
              1,
              Math.ceil((row.expires_at.getTime() - Date.now()) / 1000),
            ),
          };
        }
        if (limit === null) delayMs = Math.min(500, (row.attempts - 1) * 100);
        expires.push(row.expires_at);
      }
      const required = loginProofBits(captchaAfter, {
        pair: attempts.get(pairBucket)! - 1, address: attempts.get(addressBucket)! - 1,
      });
      if (captchaNeeded && !(await consumeLoginProof(client, {bucket: accountBucket, address}, required, captcha))) {
        // The IP budget counts requests. The other buckets count password checks.
        await client.query('UPDATE login_limits SET attempts=attempts-1 WHERE bucket IN ($1,$2)', [pairBucket,accountBucket]);
        return {captchaRequired: true as const};
      }
      return { limited: false as const, expires, delayMs };
    });
    if ('captchaRequired' in reservation)
      throw new ApiError(400, 'CAPTCHA_REQUIRED', 'Complete the verification challenge');
    if (reservation.limited) return reservation;
    if (reservation.delayMs) await delay(reservation.delayMs);
    const deadline = performance.now()+directoryPasswordTimeoutMs;
    const result = await this.db.pool.query<{
      id: string | null;
      password_hash: string | null;
      session_generation: string | null;
      managed: boolean;
      directory_passwords: boolean;
    }>(`SELECT u.id,u.password_hash,u.session_generation,EXISTS(SELECT FROM directory_sync_users WHERE user_id=u.id) AS managed,
        EXISTS(SELECT FROM directory_sync_sources WHERE enabled AND provider IN ('ldap','crowd')) AS directory_passwords
      FROM (SELECT $1::text AS email) input LEFT JOIN users u ON u.email=input.email AND u.active AND NOT u.service_account`, [email]);
    const account = result.rows[0]!;
    const remaining = () => Math.max(0,Math.ceil(deadline-performance.now()));
    const padFailure = async () => {
      const wait = remaining();
      if (account.directory_passwords && wait) await delay(wait);
    };
    // Managed accounts always use the directory. Keep the local verification workload
    // consistent and pad incorrect guesses to the same deadline as a remote bind.
    const localHash = account.managed ? null : account.password_hash;
    const [valid,directory] = await Promise.all([
      verify(localHash ?? await this.dummyHash,password),
      account.directory_passwords && account.managed && account.id
        ? this.directories.password(account.id,password,AbortSignal.timeout(remaining())) : null,
    ]);
    if (!account.id || (account.managed ? !directory : !localHash || !valid)) {
      await padFailure();
      throw invalidCredentials();
    }

    const loggedIn = await this.db.transaction(async (tx) => {
      const {client} = tx;
      if (directory && !await this.directories.recheck(client,directory)) throw invalidCredentials();
      const user = (
        await client.query<User>(
          'SELECT ' +
            profileColumns +
            ' FROM users WHERE id=$1 AND active AND NOT service_account AND password_hash IS NOT DISTINCT FROM $2 AND session_generation=$3 FOR UPDATE',
          [account.id, account.password_hash, account.session_generation],
        )
      ).rows[0];
      if (!user) throw invalidCredentials();
      if (ipLimit && !user.sysadmin) throw ipLimit;
      if (!directory && !(await client.query('SELECT id FROM users WHERE id=$1 AND sso_local_allowed(users)',[user.id])).rowCount)
        throw new ApiError(403,'SSO_REQUIRED','Sign in with your identity provider');
      if (timeZone) {
        await checkTimeZone(timeZone, client);
        const initialized = await client.query<{time_zone: string}>(
          'UPDATE users SET time_zone=$2 WHERE id=$1 AND time_zone IS NULL RETURNING time_zone',
          [user.id, timeZone],
        );
        if (initialized.rowCount) {
          user.timeZone = initialized.rows[0]!.time_zone;
          user.timeZoneInherited = false;
        }
      }
      await securityPolicy(client, true);
      const options = {remember,userAgent,ip,directory:directory??undefined};
      const factor = await this.factors.beginPasswordFactor(tx,user.id,options);
      if (factor && directory) await bindDirectoryFactor(tx,factor,directory);
      const result = factor ?? await finishAccountLogin(tx,user.id,options);
      for (const [index, bucket] of buckets.entries()) {
        await client.query(
          'UPDATE login_limits SET attempts=greatest(0,attempts-1) WHERE bucket=$1 AND expires_at=$2',
          [bucket.key, reservation.expires[index]],
        );
      }
      return {result, user};
    }).catch(async (error:unknown)=>{
      if (error instanceof ApiError && error.getStatus()===401) await padFailure();
      throw error;
    });
    if ('step' in loggedIn.result)
      return {limited: false as const, step: loggedIn.result};
    const actor: Actor = {
      id: loggedIn.user.id,
      sessionId: loggedIn.result.session.id,
      sysadmin: loggedIn.user.sysadmin,
    };
    return {
      limited: false as const,
      user: await this.users.withActions(loggedIn.user, actor),
      session: loggedIn.result.session,
    };
  }
  async logout(actor: Actor, context:{ip:string|null;userAgent?:string}) {
    await this.db.transaction((tx) =>
      this.sessions.logout(tx, actor.id, actor.sessionId, context),
    );
  }

}

@SessionOnly()
@Controller('auth')
class AuthController {
  constructor(@Inject(LoginService) private readonly service: LoginService,@Inject(Database) private readonly db:Database) {}
  @ApiResponse(z.object({required:z.boolean(),webSetupEnabled:z.boolean(),visitorId:z.string().guid().optional()}))
  @Public() @Get('setup') @LoginIpAdmission('bootstrap') status(@Req() request:Request) {
    return this.service.setupStatus(request);
  }
  @Public() @Post('setup') @Header('Cache-Control','no-store') @ApiAdditionalResponse(403,409)
  setup(@ApiBody(webSetupSchema) body: unknown, @Req() req: Request) {
    return this.service.setup(body,req);
  }
  @Public() @Get('session-policy') @LoginIpAdmission('bootstrap')
  @ApiResponse(z.object({rememberEnabled: z.boolean()}))
  sessionPolicy() { return this.service.getSessionPolicy(); }

  @Public() @Post('captcha') @LoginIpAdmission('bootstrap') @Header('Cache-Control','no-store')
  @ApiResponse(captchaChallengeSchema)
  async captcha(@ApiBody(captchaRequestSchema) body: unknown, @Req() req: Request) {
    return this.service.captcha(body, await clientAddress(req));
  }

  @Public() @Post('password/renew') @LoginIpAdmission('credential') @HttpCode(204)
  renew(@ApiBody(securityPasswordRenewSchema) body: unknown, @Req() req: LoginRequest) {
    return recoverLoginIp(req,limit=>this.service.renew(body,limit));
  }

  @Public()
  @Post('login')
  @LoginIpAdmission('credential')
  @ApiResponse(taskcupUnion([passkeyLoginResultSchema, factorLoginStepSchema]))
  @Header('Cache-Control','no-store')
  @HttpCode(200)
  async login(
    @ApiBody(loginSchema) body: unknown,
    @Req() req: LoginRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const ip = await clientAddress(req);
    const agent = req.get('user-agent');
    const parsed = loginSchema.safeParse(body);
    const email = parsed.success ? parsed.data.email : undefined;
    const result = await auditSignInFailure(this.db,{ip,userAgent:agent,route:'/auth/login',email},async ()=>{
      const outcome = await recoverLoginIp(req,limit=>this.service.login(body,ip,limit,agent));
      if (outcome.limited) {
        res.set('Retry-After', String(outcome.retryAfter));
        throw new ApiError(429, 'RATE_LIMITED', 'Too many login attempts');
      }
      return outcome;
    });
    if ('step' in result) return result.step;
    writeSessionCookie(res, result.session);
    return result.user;
  }
  @Require('account.self')
  @Post('logout')
  @HttpCode(204)
  async logout(
    @Req() req: ActorRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    await this.service.logout(req.actor,{ip:await clientAddress(req),userAgent:req.get('user-agent')});
    res.clearCookie(sessionCookie, cookieOptions());
  }
}

@Module({
  imports: [SessionsModule, UsersModule, MfaModule,DirectorySyncModule],
  controllers: [AuthController],
  providers: [LoginService],
})
export class AuthModule {}
export { AuthModule as featureModule };
export {consumeLoginProof,issueLoginProof,loginProofBaseBits} from './login-proof';
