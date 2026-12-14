import {Controller, Delete, Get, Header, HttpCode, Inject, Module, Post, Req, Res} from '@nestjs/common';
import type {Request, Response} from 'express';
import {
  accountPasskeySchema, idSchema, mfaCodeConfirmationSchema, mfaLoginResultSchema, mfaPasswordSchema,
  mfaReauthSchema, mfaRecoverySchema, mfaSetupSchema, mfaStatusSchema, pageResultSchema, pageSchema,
  passkeyAuthenticationOptionsSchema, passkeyLoginRequestSchema, passkeyLoginResultSchema, passkeyLoginSchema,
  passkeyRegistrationOptionsSchema, passkeyRegistrationRequestSchema, passkeyRegistrationSchema,
} from '@taskcup/shared';
import {Database,parse, Public, Require, SessionOnly, UnscopedParams, type ActorRequest} from '../../core';
import {ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {clientAddress} from '../../core/client-address';
import {auditSignInFailure} from '../audit';
import {LoginIpAdmission, recoverLoginIp, type LoginRequest} from '../../core/login-admission';
import {SecretsModule} from '../secrets';
import {SessionsModule} from '../sessions';
import {UsersModule} from '../users';
import {FactorRetention} from './challenges';
import {loginResponse, MfaFactors} from './factors';
import {AccountPasskeys} from './passkeys';

@SessionOnly()
@Require('mfa.factors.manage')
@Controller('profile/mfa')
class ProfileFactorsController {
  constructor(
    @Inject(MfaFactors) private readonly factors:MfaFactors,
    @Inject(AccountPasskeys) private readonly passkeys:AccountPasskeys,
  ) {}

  @Get()
  @ApiResponse(mfaStatusSchema)
  status(@Req() req: ActorRequest) {
    return this.factors.status(req.actor.id);
  }

  @Post('totp/setup')
  @Header('Cache-Control','no-store')
  @Require('account.self')
  @ApiResponse(mfaSetupSchema)
  setup(@ApiBody(mfaPasswordSchema) body:unknown,@Req() req: ActorRequest) {
    return this.factors.setup(req.actor,parse(mfaPasswordSchema,body).password);
  }

  @Post('totp/enable')
  @Header('Cache-Control','no-store')
  @ApiResponse(mfaRecoverySchema)
  enable(@ApiBody(mfaCodeConfirmationSchema) body:unknown,@Req() req: ActorRequest) {
    const {ticket,code} = parse(mfaCodeConfirmationSchema,body);
    return this.factors.enable(req.actor,ticket,code);
  }

  @Post('totp/recovery')
  @Header('Cache-Control','no-store')
  @ApiResponse(mfaRecoverySchema)
  recovery(@ApiBody(mfaReauthSchema) body:unknown,@Req() req: ActorRequest) {
    const {password,code} = parse(mfaReauthSchema,body);
    return this.factors.change(req.actor,password,code,false);
  }

  @Delete('totp')
  @HttpCode(204)
  async disable(@ApiBody(mfaReauthSchema) body:unknown,@Req() req: ActorRequest) {
    const {password,code} = parse(mfaReauthSchema,body);
    await this.factors.change(req.actor,password,code,true);
  }

  @Get('passkeys')
  @ApiResponse(pageResultSchema(accountPasskeySchema))
  list(@ApiQuery(pageSchema) query:unknown,@Req() req: ActorRequest) {
    return this.passkeys.list(req.actor.id,parse(pageSchema,query));
  }

  @Post('passkeys/options')
  @Header('Cache-Control','no-store')
  @Require('account.self')
  @ApiResponse(passkeyRegistrationOptionsSchema)
  passkeyOptions(@ApiBody(passkeyRegistrationRequestSchema) body:unknown,@Req() req: ActorRequest) {
    const {name,password} = parse(passkeyRegistrationRequestSchema,body);
    return this.passkeys.registrationOptions(req.actor,name,password);
  }

  @Post('passkeys')
  @ApiResponse(accountPasskeySchema)
  register(@ApiBody(passkeyRegistrationSchema) body:unknown,@Req() req: ActorRequest) {
    const {ticket,response} = parse(passkeyRegistrationSchema,body);
    return this.passkeys.register(req.actor,ticket,response);
  }

  @Delete('passkeys/:id')
  @HttpCode(204)
  @UnscopedParams('id')
  async remove(@ApiParam('id',idSchema) id:unknown,@ApiBody(mfaPasswordSchema) body:unknown,@Req() req: ActorRequest) {
    await this.passkeys.remove(req.actor,parse(idSchema,id),parse(mfaPasswordSchema,body).password);
  }
}

@SessionOnly()
@Controller('auth')
class FactorLoginController {
  constructor(
    @Inject(MfaFactors) private readonly factors:MfaFactors,
    @Inject(AccountPasskeys) private readonly passkeys:AccountPasskeys,
    @Inject(Database) private readonly db:Database,
  ) {}

  @Public()
  @Post('mfa/complete')
  @LoginIpAdmission('credential')
  @HttpCode(200)
  @Header('Cache-Control','no-store')
  @ApiResponse(mfaLoginResultSchema)
  async complete(
    @ApiBody(mfaCodeConfirmationSchema) body:unknown,@Req() req:LoginRequest,@Res({passthrough:true}) res:Response,
  ) {
    const {ticket,code} = parse(mfaCodeConfirmationSchema,body);
    const context = {ip:await clientAddress(req),userAgent:req.get('user-agent')};
    const result = await auditSignInFailure(this.db,{...context,route:'/auth/mfa/complete'},()=>
      recoverLoginIp(req,limit=>this.factors.complete(ticket,code,context,limit)));
    return loginResponse(res,result);
  }

  @Public()
  @Post('passkey/options')
  @LoginIpAdmission('bootstrap')
  @Header('Cache-Control','no-store')
  @ApiResponse(passkeyAuthenticationOptionsSchema)
  async passkeyOptions(@ApiBody(passkeyLoginRequestSchema) body:unknown,@Req() req:Request) {
    const {remember} = parse(passkeyLoginRequestSchema,body);
    return this.passkeys.authenticationOptions(remember,await clientAddress(req));
  }

  @Public()
  @Post('passkey')
  @LoginIpAdmission('credential')
  @HttpCode(200)
  @Header('Cache-Control','no-store')
  @ApiResponse(passkeyLoginResultSchema)
  async passkey(@ApiBody(passkeyLoginSchema) body:unknown,@Req() req:LoginRequest,@Res({passthrough:true}) res:Response) {
    const {ticket,response} = parse(passkeyLoginSchema,body);
    const context = {ip:await clientAddress(req),userAgent:req.get('user-agent')};
    const result = await auditSignInFailure(this.db,{...context,route:'/auth/passkey'},()=>
      recoverLoginIp(req,limit=>this.passkeys.authenticate(ticket,response,context,limit)));
    return loginResponse(res,result);
  }
}

@SessionOnly()
@Require('admin.users.manage')
@Controller('admin/security/users')
class AdminFactorsController {
  constructor(@Inject(MfaFactors) private readonly factors:MfaFactors) {}

  @Post(':id/reset-mfa')
  @UnscopedParams('id')
  @HttpCode(204)
  reset(@ApiParam('id',idSchema) id:unknown,@Req() req: ActorRequest) {
    return this.factors.reset(req.actor,parse(idSchema,id));
  }
}

@Module({
  imports:[SecretsModule,SessionsModule,UsersModule],
  controllers:[ProfileFactorsController,FactorLoginController,AdminFactorsController],
  providers:[MfaFactors,AccountPasskeys,FactorRetention],
  exports:[MfaFactors],
})
export class MfaModule {}
export {resetAccountFactors} from './factors';
export {MfaFactors,MfaModule as featureModule};
