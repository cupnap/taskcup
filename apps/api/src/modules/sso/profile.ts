import {Controller,Get,Inject,Req} from '@nestjs/common';
import {z} from 'zod';
import {Database,Require,type ActorRequest} from '../../core';
import {ApiResponse} from '../../core/api-schema';

@Controller('profile/sso')
export class SsoProfileController {
  constructor(@Inject(Database) private readonly db:Database) {}
  @Get() @Require('account.self') @ApiResponse(z.object({managed:z.boolean(),domain:z.string().nullable()}))
  async status(@Req() req:ActorRequest) {
    const {rows:[owner]} = await this.db.pool.query<{domain:string}>(`
      SELECT d.name AS domain FROM users u JOIN sso_domains d ON d.name=split_part(u.email,'@',2)
      WHERE u.id=$1 AND NOT u.service_account AND d.claimed AND d.verified_at IS NOT NULL`,[req.actor.id]);
    return {managed:!!owner,domain:owner?.domain ?? null};
  }
}
