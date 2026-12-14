import {Controller,Get,Header,Inject,Req,Res} from '@nestjs/common';
import {factorLoginStepSchema} from '@taskcup/shared';
import type {Request,Response} from 'express';
import {Database,Public,tokenHash,ApiError} from '../../core';
import {ApiResponse} from '../../core/api-schema';
import {LoginIpAdmission} from '../../core/login-admission';
import {SecretStore} from '../secrets';
import {handoffCookie,handoffOptions} from '../sessions';
export {handoffCookie,handoffOptions} from '../sessions';

@Controller('sso')
export class FactorController {
  constructor(@Inject(Database) private readonly db:Database,@Inject(SecretStore) private readonly secrets:SecretStore) {}
  @Public() @Get('factor') @LoginIpAdmission('bootstrap') @Header('Cache-Control','no-store') @ApiResponse(factorLoginStepSchema)
  async factor(@Req() req:Request,@Res({passthrough:true}) res:Response) {
    const name = handoffCookie();
    const value = req.get('cookie')?.split(';').map(item=>item.trim()).find(item=>item.startsWith(name+'='))?.slice(name.length+1);
    const missing = () => new ApiError(404,'NOT_FOUND','Sign-in has expired');
    if (!value || !/^[a-f0-9]{64}$/.test(value)) throw missing();
    const reference = tokenHash(value);
    const step = await this.db.transaction(async ({client})=>{
      const live = await client.query('SELECT 1 FROM sso_factor_handoffs WHERE token_hash=$1 AND expires_at>now() FOR UPDATE',[reference]);
      if (!live.rowCount) throw missing();
      const secret = await this.secrets.read(client,{namespace:'sso-factor',reference});
      if (!secret) throw missing();
      await client.query('DELETE FROM sso_factor_handoffs WHERE token_hash=$1',[reference]);
      return factorLoginStepSchema.parse(JSON.parse(secret));
    });
    res.clearCookie(name,handoffOptions());
    return step;
  }
}
