import {Controller, Get, Header, Inject, Injectable, Module, Put} from '@nestjs/common';
import {
  apiLimitDetailsSchema, apiLimitRestrictedPage, apiLimitUpdateSchema, pageSchema,
  type ApiLimitPolicy, type ApiLimitRestriction, type ApiLimitUpdate,
} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService, ApiError, Database, parse, Require} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiQuery, ApiResponse} from '../../core/api-schema';
import {queryPage} from '../../core/pagination';
import {Retention} from '../../core/retention';
import {registeredPerson, selectablePerson} from '../../core/selectable-people';

type PolicyRow = {version:number;settings:Omit<ApiLimitPolicy,'version'>};
type Restricted = Omit<ApiLimitRestriction,'retryAt'> & {id:string;retryAt:Date};

@Injectable()
class ApiLimits {
  constructor(@Inject(Database) private readonly db:Database, @Inject(AccessService) private readonly access:AccessService) {}

  async read() {
    const {rows:[row]} = await this.db.pool.query<PolicyRow>('SELECT version,settings FROM api_limit_policy WHERE singleton');
    return this.details(this.db.pool,row!);
  }

  private async details(client:Pick<PoolClient,'query'>,{settings,version}:PolicyRow) {
    const accounts = [...settings.exemptUserIds,...Object.keys(settings.userOverrides)];
    const exemptUsers = accounts.length ? (await client.query<{id:string;name:string}>(
      `SELECT id,name FROM users u WHERE id=ANY($1::uuid[]) AND ${registeredPerson('u')} ORDER BY name,id`,[accounts],
    )).rows : [];
    return {...settings,version,exemptUsers};
  }

  async save({version,...settings}:ApiLimitUpdate) {
    const saved=await this.db.transaction(async ({client,publish})=>{
      const {rows:[current]} = await client.query<PolicyRow>(
        'SELECT version,settings FROM api_limit_policy WHERE singleton FOR UPDATE',
      );
      if (current?.version!==version) throw new ApiError(409,'CONFLICT','API limits were changed by another administrator');
      if (settings.exemptUserIds)
        settings.exemptUserIds = [...new Set(settings.exemptUserIds.map(id=>id.toLowerCase()))].sort();
      if (settings.userOverrides)
        settings.userOverrides = Object.fromEntries(Object.entries(settings.userOverrides).map(([id,rule])=>[id.toLowerCase(),rule]));
      const final = {...current.settings,...settings};
      if (final.exemptUserIds.some(id=>Object.hasOwn(final.userOverrides,id)))
        throw new ApiError(400,'INVALID_INPUT','A user can have only one exemption');
      const previous = new Set([...current.settings.exemptUserIds,...Object.keys(current.settings.userOverrides)]);
      const added = [...final.exemptUserIds,...Object.keys(final.userOverrides)].filter(id=>!previous.has(id));
      if (added.length) {
        const {rowCount} = await client.query(
          `SELECT id FROM users u WHERE id=ANY($1::uuid[]) AND ${registeredPerson('u')}`,[added],
        );
        if (rowCount!==added.length) throw new ApiError(400,'INVALID_INPUT','Unknown user');
      }
      const {rows:[row]} = await client.query<PolicyRow>(
        `UPDATE api_limit_policy SET settings=settings || $2::jsonb,
           version=version+CASE WHEN settings IS DISTINCT FROM settings || $2::jsonb THEN 1 ELSE 0 END
         WHERE singleton AND version=$1 RETURNING settings,version`,[version,JSON.stringify(settings)],
      );
      if (!row) throw new ApiError(409,'CONFLICT','API limits were changed by another administrator');
      if (row.version!==version) publish({type:'api-limits.changed',payload:{version:row.version}});
      return this.details(client,row);
    });
    this.access.apiAdmission.invalidate(saved.version);
    return saved;
  }

  async restricted(page:{limit:number;cursor?:string}) {
    const result = await queryPage<Restricted>(this.db,{
      sql:`SELECT c.kind || '/' || c.subject AS id,c.kind,c.owner AS "userId",u.name AS "userName",c.restricted_until AS "retryAt"
        FROM api_limit_counters c JOIN api_limit_policy p ON p.singleton
          AND api_limit_rule_version(p.rule_versions,c.kind,c.owner)=c.version
        JOIN users u ON u.id=c.owner AND ${selectablePerson('u')}
        WHERE c.restricted_until>statement_timestamp()
          AND NOT ((p.settings->'exemptUserIds') ? c.owner::text)
          AND (c.kind='user' OR (c.kind='session' AND EXISTS (
            SELECT FROM sessions s CROSS JOIN account_security_policy security
            WHERE s.id=(CASE WHEN c.kind='session' THEN c.subject END)::uuid AND s.user_id=c.owner AND account_session_live(s,security))))`,
    },page,{keys:[{column:'retryAt',direction:'desc'}],id:{column:'id'}});
    return {...result,items:result.items.map(({kind,userId,userName,retryAt})=>({kind,userId,userName,retryAt:retryAt.toISOString()}))};
  }
}

@Injectable()
class ApiLimitRetention extends Retention {
  constructor(@Inject(Database) private readonly db:Database) {super();}
  async purge() {
    const {rowCount} = await this.db.pool.query(
      `WITH expired AS (SELECT kind,subject FROM api_limit_counters WHERE expires_at<statement_timestamp()
        ORDER BY expires_at,kind,subject LIMIT 1000 FOR UPDATE SKIP LOCKED)
       DELETE FROM api_limit_counters c USING expired e WHERE (c.kind,c.subject)=(e.kind,e.subject)`,
    );
    return rowCount;
  }
}

@Controller('admin/api-limits')
class ApiLimitsController {
  constructor(@Inject(ApiLimits) private readonly limits:ApiLimits) {}

  @Get() @Require('api-limits.inspect') @ApiResponse(apiLimitDetailsSchema) @Header('Cache-Control','no-store')
  read() {return this.limits.read();}

  @Put() @Require('api-limits.manage') @ApiResponse(apiLimitDetailsSchema) @ApiAdditionalResponse(400,409)
  update(@ApiBody(apiLimitUpdateSchema) input:unknown) {return this.limits.save(parse(apiLimitUpdateSchema,input));}

  @Get('restricted') @Require('api-limits.inspect') @ApiResponse(apiLimitRestrictedPage) @Header('Cache-Control','no-store')
  restricted(@ApiQuery(pageSchema) input:unknown) {return this.limits.restricted(parse(pageSchema,input));}
}

@Module({controllers:[ApiLimitsController],providers:[ApiLimits,ApiLimitRetention]})
export class featureModule {}
