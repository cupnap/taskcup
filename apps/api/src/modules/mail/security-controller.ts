import {Controller, Delete, Get, Header, HttpCode, Inject, Logger, Post, Req, Res} from '@nestjs/common';
import type {Request, Response} from 'express';
import {
  adminVerificationSchema, adminVerificationStatusSchema, forgotPasswordSchema, securityMailQueuedSchema,
  tokenVerificationCodeSchema, type Actor,
} from '@taskcup/shared';
import {z} from 'zod';
import {
  AccessService, AdminVerificationEndpoint, ApiError, Database, parse, Public, Require, SessionOnly, type ActorRequest,
} from '../../core';
import {ApiBody, ApiResponse} from '../../core/api-schema';
import {clientAddress} from '../../core/client-address';
import {MailSecurity} from './security';
import {accountProofTransaction, checkAccountPassword} from '../sessions';

const empty = z.object({}).strict();

@SessionOnly()
@Controller()
export class SecurityMailController {
  private readonly logger = new Logger(SecurityMailController.name);

  constructor(@Inject(MailSecurity) private readonly mail: MailSecurity) {}

  @Public()
  @Post('auth/forgot-password')
  @HttpCode(202)
  @ApiResponse(securityMailQueuedSchema)
  @Header('Cache-Control','no-store')
  async forgot(
    @ApiBody(forgotPasswordSchema) body: unknown,@Req() req: Request,@Res({passthrough:true}) res: Response,
  ) {
    const {email} = parse(forgotPasswordSchema,body);
    const ip = await clientAddress(req);
    if (await this.mail.allowPasswordReset(email,ip)) {
      // The account lookup and mail preparation must start after the generic response is sent.
      res.once('finish',() => {
        void this.mail.queuePasswordReset(email).catch(() => {
          this.logger.error('Could not queue password reset email');
        });
      });
    }
    return {status:'queued'} as const;
  }

  @Require('tokens.self')
  @Post('profile/tokens/verification/request')
  @HttpCode(202)
  @ApiResponse(securityMailQueuedSchema)
  @Header('Cache-Control','no-store')
  request(@ApiBody(empty) body: unknown,@Req() req: ActorRequest) {
    parse(empty,body ?? {});
    return this.mail.requestTokenVerification(req.actor);
  }

  @Require('tokens.self')
  @Post('profile/tokens/verification/confirm')
  @HttpCode(204)
  confirm(@ApiBody(tokenVerificationCodeSchema) body: unknown,@Req() req: ActorRequest) {
    return this.mail.confirmTokenVerification(req.actor,parse(tokenVerificationCodeSchema,body).code);
  }
}

@SessionOnly()
@Require('mfa.admin.verify')
@AdminVerificationEndpoint()
@Controller('auth/admin/verify')
export class AdminVerificationController {
  constructor(@Inject(Database) private readonly db: Database, @Inject(AccessService) private readonly access: AccessService) {}

  @Get()
  @Header('Cache-Control','no-store')
  @ApiResponse(adminVerificationStatusSchema)
  async status(@Req() req: ActorRequest) {
    const {rows:[state]} = await this.db.pool.query<{required:boolean;verified:boolean;provider:unknown}>(`
      SELECT p.admin_reauth_minutes>0 AS required,
        coalesce(s.admin_verified_until>clock_timestamp() AND account_session_live(s),false) AS verified,
        CASE WHEN f.id IS NOT NULL THEN jsonb_build_object('id',f.id,'protocol',f.protocol,'name',f.name) END AS provider
      FROM account_security_policy p LEFT JOIN sessions s ON s.id=$1 AND s.user_id=$2
      LEFT JOIN sso_providers f ON f.id=s.sso_provider_id AND f.enabled`,
      [req.actor.sessionId,req.actor.id]);
    if (state?.provider) return state;
    return {required:state!.required,verified:state!.verified};
  }

  @Post()
  @HttpCode(204)
  verify(@ApiBody(adminVerificationSchema) body: unknown,@Req() req: ActorRequest) {
    return this.elevate(req.actor,parse(adminVerificationSchema,body).password);
  }

  @Delete()
  @HttpCode(204)
  async end(@Req() req: ActorRequest) {
    await this.db.transaction(async ({client}) => {
      await client.query('UPDATE sessions SET admin_verified_until=NULL WHERE id=$1 AND user_id=$2',
        [req.actor.sessionId,req.actor.id]);
    });
  }

  private async elevate(actor: Actor,password: string) {
    await accountProofTransaction(this.db,async ({client}) => {
      const account = await checkAccountPassword(client,actor,password);
      if (account instanceof ApiError) return account;
      if (!await this.access.can(actor, 'mfa.admin.verify', {}, client))
        throw new ApiError(403, 'FORBIDDEN', 'Permission denied');
      const updated = await client.query(`UPDATE sessions s SET admin_verified_until=clock_timestamp() +
          (CASE WHEN p.admin_reauth_minutes>0 THEN p.admin_reauth_minutes ELSE 5 END) * interval '1 minute'
        FROM account_security_policy p
        WHERE s.id=$1 AND s.user_id=$2 AND account_session_live(s)`,[actor.sessionId,actor.id]);
      if (!updated.rowCount) throw new ApiError(401,'UNAUTHENTICATED','Sign in required');
    });
  }
}
