import {Controller,Get,Header,Inject,Injectable,Patch} from '@nestjs/common';
import {pushPolicySchema,type PushPolicy} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {ApiError,Database,parse,Require} from '../../core';
import {ApiAdditionalResponse,ApiBody,ApiQuery,ApiResponse} from '../../core/api-schema';
import {destinationHost,outboundUrl} from '../../core/outbound-policy';

const columns = 'version,ttl_seconds AS "ttlSeconds",max_age_seconds AS "maxAgeSeconds",additional_hosts AS "additionalHosts"';
const builtIn = new Set(['fcm.googleapis.com','updates.push.services.mozilla.com','push.services.mozilla.com']);
const empty = z.object({}).strict();

export function pushProvider(endpoint:string,policy:PushPolicy) {
  const url = outboundUrl(endpoint);
  const host = destinationHost(url);
  const isFixture = url.host === 'push-fixture:9443' && process.env.PUSH_TEST_PROVIDER === url.host;
  if (url.protocol==='https:' && !url.hash && (isFixture || (!url.port && (builtIn.has(host) ||
    host.endsWith('.push.apple.com') || host.endsWith('.notify.windows.com') || policy.additionalHosts.includes(host))))) return url;
  throw new ApiError(400,'OUTBOUND_ADDRESS','This host is not an approved Web Push provider');
}

@Injectable()
export class PushSettings {
  constructor(@Inject(Database) private readonly db:Database) {}

  async read(connection:Pick<PoolClient,'query'> = this.db.pool) {
    const {rows:[row]} = await connection.query<PushPolicy>(`SELECT ${columns} FROM push_policy WHERE singleton`);
    return row!;
  }

  save(input:PushPolicy) {
    return this.db.transaction(async ({client,publish}) => {
      const {rows:[policy]} = await client.query<PushPolicy>(`
        UPDATE push_policy SET version=version+1,ttl_seconds=$2,max_age_seconds=$3,additional_hosts=$4
        WHERE singleton AND version=$1 RETURNING ${columns}`,
      [input.version,input.ttlSeconds,input.maxAgeSeconds,input.additionalHosts]);
      if (!policy) throw new ApiError(409,'CONFLICT','Push settings have changed');
      publish({type:'push.policy.changed',payload:{version:policy.version}});
      return policy;
    });
  }
}

@Controller('admin/push')
@Require('push.admin')
export class PushAdminController {
  constructor(@Inject(PushSettings) private readonly settings:PushSettings) {}

  @Get()
  @Header('Cache-Control','no-store')
  @ApiResponse(pushPolicySchema)
  read(@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.settings.read();
  }

  @Patch()
  @Header('Cache-Control','no-store')
  @ApiResponse(pushPolicySchema)
  @ApiAdditionalResponse(409)
  save(@ApiQuery(empty) query:unknown,@ApiBody(pushPolicySchema) body:unknown) {
    parse(empty,query);
    return this.settings.save(parse(pushPolicySchema,body));
  }
}
