import {Controller,Get,Header,HttpCode,Inject,Injectable,Logger,Post,Req} from '@nestjs/common';
import type {Request} from 'express';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {captchaChallengeSchema,captchaSchema,captchaRequestSchema,emailSchema,nameSchema,passwordSchema} from '@taskcup/shared';
import {AccessService,ApiError,Database,Public,parse,tokenHash} from '../../core';
import {ApiBody,ApiQuery,ApiResponse} from '../../core/api-schema';
import {Retention} from '../../core/retention';
import {clientAddress} from '../../core/client-address';
import {admitLoginStep,LoginIpAdmission} from '../../core/login-admission';
import {consumeLoginProof,issueLoginProof,loginProofBaseBits} from '../auth';
import {MailVerification,MailSettings} from '../mail';
import {installPassword} from '../sessions';
import {signupAllowed} from './access-policy';
import {domainName,policySchema,publicProvider} from './schemas';

const discovery = z.object({domain:domainName.optional()}).strict();
const signup = z.object({email:emailSchema,name:nameSchema.optional(),captcha:captchaSchema}).strict();
const confirmation = z.object({email:emailSchema,name:nameSchema,code:z.string().regex(/^\d{8}$/),password:passwordSchema}).strict();

@Controller('sso')
@Public()
export class SignupController {
  constructor(@Inject(Database) private readonly db:Database,@Inject(MailVerification) private readonly mail:MailVerification,
    @Inject(MailSettings) private readonly settings:MailSettings, @Inject(AccessService) private readonly access:AccessService) {}

  @Get('discovery') @LoginIpAdmission('bootstrap') @Header('Cache-Control','no-store')
  @ApiResponse(z.object({providers:z.array(publicProvider),signup:policySchema.shape.signup}))
  async discovery(@ApiQuery(discovery) input:unknown,@Req() req:Request) {
    // The sign-in page asks again as the address domain changes; offices share one network.
    await admitLoginStep(this.db.pool,req,'sso:discovery',300);
    const {domain} = parse(discovery,input);
    const {rows:[route]} = await this.db.pool.query('SELECT provider_id FROM sso_domains WHERE name=$1 AND verified_at IS NOT NULL',[domain]);
    const {rows:providers} = await this.db.pool.query(`SELECT id,name,protocol FROM sso_providers WHERE enabled
      AND (id=$1 OR ($1::uuid IS NULL AND NOT domain_only))
      ORDER BY name,id`,[route?.provider_id]);
    return {providers,signup:(await this.db.pool.query('SELECT signup FROM sso_policy')).rows[0].signup};
  }

  @Post('signup/captcha') @Header('Cache-Control','no-store') @ApiResponse(captchaChallengeSchema)
  async captcha(@ApiBody(captchaRequestSchema) input:unknown,@Req() req:Request) {
    const {email} = parse(captchaRequestSchema,input);
    await signupAllowed(this.db.pool,email);
    const address = tokenHash(await clientAddress(req));
    const bucket = 'signup:'+tokenHash(email);
    return issueLoginProof(this.db,{bucket,address},{pair:bucket+':'+address,address:'signup-ip:'+address});
  }

  @Post('signup') @HttpCode(202) @ApiResponse(z.object({status:z.literal('queued')}))
  async signup(@ApiBody(signup) input:unknown,@Req() req:Request) {
    const {email,captcha} = parse(signup,input);
    const binding = {bucket:'signup:'+tokenHash(email),address:tokenHash(await clientAddress(req))};
    await this.db.transaction(async tx=>{
      const {client} = tx;
      await signupAllowed(client,email);
      if (!await consumeLoginProof(client,binding,loginProofBaseBits,captcha))
        throw new ApiError(400,'CAPTCHA_REQUIRED','Complete the verification challenge');
      await this.settings.ensureEnabled(client);
      const {rows:[added]} = await client.query<{id:string}>(
        "INSERT INTO users(email,name) VALUES($1,'') ON CONFLICT(email) DO NOTHING RETURNING id",[email]);
      if (added) await client.query('INSERT INTO sso_signup_pending(user_id) VALUES($1)',[added.id]);
      const {rows:[candidate]} = await client.query<{id:string}>(
        "SELECT id FROM users WHERE email=$1 AND status='invited' AND NOT service_account FOR UPDATE",[email]);
      if (!candidate) return;
      const {rows:[pending]} = await client.query<{expired:boolean;recent:boolean}>(`
        SELECT expires_at<=statement_timestamp() AS expired,EXISTS(SELECT FROM mail_verification_challenges
          WHERE user_id=$1 AND created_at>statement_timestamp()-interval '1 minute') AS recent
        FROM sso_signup_pending WHERE user_id=$1`,[candidate.id]);
      if (!pending) return;
      if (pending.expired) {
        await client.query('UPDATE sso_signup_pending SET expires_at=DEFAULT WHERE user_id=$1',[candidate.id]);
        await client.query('DELETE FROM mail_verification_challenges WHERE user_id=$1',[candidate.id]);
      }
      if (pending.expired || !pending.recent) await this.mail.queue(tx,candidate.id);
    });
    // Existing accounts receive the same acknowledgement.
    return {status:'queued'};
  }

  @Post('signup/confirm') @HttpCode(204)
  async confirm(@ApiBody(confirmation) input:unknown) {
    const {email,name,code,password} = parse(confirmation,input);
    const ok = await this.db.transaction(async tx=>{
      await this.access.lockPermissionChanges(tx.client);
      await signupAllowed(tx.client,email);
      const {rows:[account]} = await tx.client.query<{id:string}>(`SELECT u.id FROM users u JOIN sso_signup_pending p ON p.user_id=u.id
        WHERE u.email=$1 AND u.status='invited' AND NOT u.service_account FOR UPDATE OF u`,[email]);
      if (!account || !(await tx.client.query('SELECT 1 FROM sso_signup_pending WHERE user_id=$1 AND expires_at>clock_timestamp()',
        [account.id])).rowCount || !await this.mail.verifyCode(tx,account.id,code)) return false;
      await tx.client.query('UPDATE users SET name=$2 WHERE id=$1',[account.id,name]);
      await installPassword(tx,account.id,password);
      await tx.client.query('SELECT directory_add_default_groups($1)', [account.id]);
      await tx.client.query('DELETE FROM sso_signup_pending WHERE user_id=$1',[account.id]);
      await tx.client.query('DELETE FROM account_links WHERE user_id=$1',[account.id]);
      tx.publish({type:'sso.signup.confirmed',payload:{userId:account.id}});
      return true;
    });
    if (!ok) throw new ApiError(400,'MAIL_VERIFICATION_CODE','Invalid or expired email verification code');
  }
}


type ExpiredSignup = {id:string;expiresAt:string};
const cleanupBatchSize = 100;

@Injectable()
export class SignupRetention extends Retention {
  private readonly logger = new Logger(SignupRetention.name);

  constructor(@Inject(Database) private readonly db:Database) { super(); }

  async purge() {
    let removed = 0;
    let after:ExpiredSignup|undefined;
    for (;;) {
      const {rows,deleted} = await this.db.transaction(async ({client})=>{
        const {rows} = await client.query<ExpiredSignup>(`SELECT u.id,p.expires_at::text AS "expiresAt"
          FROM sso_signup_pending p JOIN users u ON u.id=p.user_id
          WHERE p.expires_at<=statement_timestamp() AND u.status='invited'
            AND ($1::timestamptz IS NULL OR (p.expires_at,p.user_id)>($1,$2::uuid))
          ORDER BY p.expires_at,p.user_id LIMIT $3 FOR UPDATE OF u SKIP LOCKED`,
        [after?.expiresAt ?? null,after?.id ?? null,cleanupBatchSize]);
        return {rows,deleted:rows.length ? await this.deleteBatch(client,rows.map(row=>row.id)) : 0};
      });
      removed += deleted;
      if (rows.length<cleanupBatchSize) return removed;
      after = rows.at(-1);
    }
  }

  private async deleteBatch(client:PoolClient,ids:string[]) {
    const deleted = await this.tryDelete(client,ids);
    if (deleted!==null) return deleted;
    let recovered = 0;
    for (const id of ids) {
      const count = ids.length===1 ? null : await this.tryDelete(client,[id]);
      if (count===null) this.logger.warn(`Signup cleanup blocked by a foreign key for account ${id}`);
      else recovered += count;
    }
    return recovered;
  }

  private async tryDelete(client:PoolClient,ids:string[]) {
    await client.query('SAVEPOINT signup_cleanup');
    let count:number|null;
    try {
      // Recheck expiration after taking the user locks, in case a renewal just committed.
      count = (await client.query(`DELETE FROM users u USING sso_signup_pending p
        WHERE u.id=p.user_id AND u.id=ANY($1::uuid[]) AND u.status='invited'
          AND p.expires_at<=statement_timestamp()`,[ids])).rowCount ?? 0;
    } catch (error) {
      if (typeof error!=='object' || error===null || !('code' in error) || error.code!=='23503') throw error;
      await client.query('ROLLBACK TO SAVEPOINT signup_cleanup');
      count = null;
    }
    await client.query('RELEASE SAVEPOINT signup_cleanup');
    return count;
  }
}
