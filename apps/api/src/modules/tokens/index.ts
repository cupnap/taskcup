import {registeredPerson} from '../../core/selectable-people';
import { ApiBody, ApiQuery, ApiResponse } from '../../core/api-schema';
import { Controller, Delete, Get, Header, HttpCode, Inject, Injectable, Module, Param, Patch, Post, Req } from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  apiTokenInfoSchema, issuedApiTokenSchema, serviceAccountSchema, pageResultSchema,
  adminTokenPageSchema, createApiTokenSchema, createServiceAccountSchema, idSchema, pageSchema, searchPageSchema,
  updateServiceAccountSchema, type Actor, type TokenScope, type ApiTokenInfo, type User,
} from '@taskcup/shared';
import { AccessService, ApiError, Database, parse, Require, tokenHash, UnscopedParams, type ActorRequest } from '../../core';
import { recordCredentialAudit } from '../../core/audit';
import { byName, queryPage } from '../../core/pagination';
import { publicColumns, Users, UsersModule } from '../users';
import type { PoolClient } from 'pg';
import { TokenRetention } from './retention';
import { requireTokenVerification } from '../mail';
import { accountSessionProof, securityPolicy } from '../sessions';

const tokenColumns = `id,owner_id AS "ownerId",name,scopes,created_at AS "createdAt",expires_at AS "expiresAt",
  last_used_at AS "lastUsedAt",host(last_used_ip) AS "lastUsedIp"`;
const missing = () => new ApiError(404, 'NOT_FOUND', 'Credential not found');

export async function insertServiceAccount(client: PoolClient, name: string) {
  const result = await client.query<User>(
    'INSERT INTO users(name,email,service_account) VALUES($1,$2,true) RETURNING ' + publicColumns,
    [name,randomUUID() + '@service.invalid'],
  );
  return result.rows[0]!;
}

export async function insertApiToken(client: PoolClient, owner: string, name: string, scopes: TokenScope[], days: number, secret: string) {
  const {rows:[token]} = await client.query<ApiTokenInfo>(
    `INSERT INTO api_tokens(owner_id,name,scopes,expires_at,token_hash)
     VALUES($1,$2,$3,now()+$4*interval '1 day',$5) RETURNING ` + tokenColumns,
    [owner,name,scopes,days,tokenHash(secret)],
  );
  return token!;
}

@Injectable()
class ApiTokens {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  list(query: unknown, self?: string) {
    const page = parse(self ? pageSchema : adminTokenPageSchema, query);
    const owner = self ?? ('ownerId' in page ? page.ownerId : undefined);
    return queryPage<ApiTokenInfo>(this.db, {
      sql:'SELECT ' + tokenColumns + ' FROM api_tokens WHERE revoked_at IS NULL AND ($1::uuid IS NULL OR owner_id=$1)', values:[owner],
    }, page, {keys:[{column:'createdAt',direction:'desc'}], id:{column:'id'}});
  }

  async create(owner: string, body: unknown, actor: Actor, service = false) {
    parse(idSchema, owner);
    const {name, scopes, days} = parse(createApiTokenSchema, body);
    if (scopes.includes('directory:provision') && (!service || scopes.length!==1))
      throw new ApiError(400,'TOKEN_SCOPE_FORBIDDEN','Provisioning requires a dedicated service account token');
    const directory = scopes.includes('directory:admin');
    return this.db.transaction(async tx => {
      const {client} = tx;
      if (directory) await this.access.lockPermissionChanges(client, 'shared');
      await securityPolicy(client,true);
      const {rows:[user]} = await client.query<{sysadmin:boolean;tokens_allowed:boolean}>(
        'SELECT sysadmin,service_account OR sso_personal_tokens_allowed(id) AS tokens_allowed FROM users WHERE id=$1 AND active AND service_account=$2 FOR SHARE',[owner,service],
      );
      if (!user) throw missing();
      if (!user.tokens_allowed) throw new ApiError(403,'SSO_PERSONAL_TOKENS_BLOCKED','The sign-in policy blocks personal API tokens');
      if (scopes.includes('monitoring') && !service)
        throw new ApiError(400,'TOKEN_SCOPE_FORBIDDEN','Monitoring requires a service account');
      if (!user.sysadmin && scopes.includes('system:admin'))
        throw new ApiError(400,'TOKEN_SCOPE_FORBIDDEN','The system administration scope is available only to system administrators');
      if (directory && (service || !(
        await this.access.can(actor, 'permission-directory.users.admin', {}, client) ||
        await this.access.can(actor, 'permission-directory.product.admin', {}, client)
      ))) throw new ApiError(400,'DIRECTORY_TOKEN_SCOPE_FORBIDDEN','The directory administration scope requires user access or product administration');
      if (service || user.sysadmin || directory) await this.access.requireAdminVerification(actor,{client,always:directory});
      if (!await accountSessionProof(client,actor)) throw new ApiError(401,'UNAUTHENTICATED','Sign in required');
      if (!service) await requireTokenVerification(client,actor);
      const secret = 'trk_' + randomBytes(32).toString('base64url');
      const token = await insertApiToken(client,owner,name,scopes,days,secret);
      recordCredentialAudit('tokenCreated',name);
      if (!service) tx.publish({type:'mfa.security.notice',payload:{userId:owner,kind:'token-created'}});
      return {...token,secret};
    });
  }

  async revoke(id: string, actor?: Actor) {
    parse(idSchema,id);
    await this.db.transaction(async ({client}) => {
      if (actor) {
        await securityPolicy(client,true);
        if (!await accountSessionProof(client,actor)) throw new ApiError(401,'UNAUTHENTICATED','Sign in required');
      }
      const {rows:[token]} = await client.query<{id:string;name:string}>(
        `UPDATE api_tokens SET revoked_at=statement_timestamp()
         WHERE id=$1 AND revoked_at IS NULL AND ($2::uuid IS NULL OR owner_id=$2)
         RETURNING id,name`,[id,actor?.id],
      );
      if (!token) throw missing();
      recordCredentialAudit('tokenRevoked',token.name);
      return token;
    });
  }
}

@Require('tokens.self')
@Controller('profile/tokens')
class PersonalTokensController {
  constructor(@Inject(ApiTokens) private readonly tokens: ApiTokens) {}
  @ApiResponse(pageResultSchema(apiTokenInfoSchema))
  @Get() list(@Req() req: ActorRequest, @ApiQuery(pageSchema) query: unknown) {
    return this.tokens.list(query,req.actor.id);
  }
  @ApiResponse(issuedApiTokenSchema)
  @Post() @Header('Cache-Control','no-store') create(@Req() req: ActorRequest, @ApiBody(createApiTokenSchema) body: unknown) {
    return this.tokens.create(req.actor.id,body,req.actor);
  }
  @Delete(':tokenId') @UnscopedParams('tokenId') @HttpCode(204)
  revoke(@Req() req: ActorRequest, @Param('tokenId') id: string) {
    return this.tokens.revoke(id,req.actor);
  }
}

@Require('tokens.admin')
@Controller('admin/tokens')
class AdminTokensController {
  constructor(@Inject(ApiTokens) private readonly tokens: ApiTokens) {}
  @ApiResponse(pageResultSchema(apiTokenInfoSchema))
  @Get() list(@ApiQuery(adminTokenPageSchema) query: unknown) {
    return this.tokens.list(query);
  }
  @Delete(':tokenId') @UnscopedParams('tokenId') @HttpCode(204)
  revoke(@Param('tokenId') id: string) {
    return this.tokens.revoke(id);
  }
}

@Require('tokens.accounts')
@Controller('service-accounts')
class ServiceAccountsController {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(ApiTokens) private readonly tokens: ApiTokens,
    @Inject(Users) private readonly users: Users,
  ) {}
  @ApiResponse(pageResultSchema(serviceAccountSchema))
  @Get() list(@ApiQuery(searchPageSchema) query: unknown) {
    const page = parse(searchPageSchema,query);
    return queryPage<User>(this.db,{
      sql:`SELECT ${publicColumns} FROM users WHERE service_account AND ${registeredPerson('users')}
        AND ($1::text IS NULL OR strpos(lower(name),lower($1))>0)`,
      values:[page.q],
    },page,byName);
  }
  @ApiResponse(serviceAccountSchema)
  @Post() create(@ApiBody(createServiceAccountSchema) body: unknown) {
    const {name} = parse(createServiceAccountSchema, body);
    return this.db.transaction(async ({client}) => {
      const account = await insertServiceAccount(client,name);
      recordCredentialAudit('serviceAccountCreated',name);
      return account;
    });
  }
  @ApiResponse(serviceAccountSchema)
  @Patch(':accountId') @UnscopedParams('accountId')
  async update(@Param('accountId') id: string, @ApiBody(updateServiceAccountSchema) body: unknown) {
    parse(idSchema,id);
    const changes = parse(updateServiceAccountSchema,body);
    return this.db.transaction(async ({client}) => {
      if (!(await client.query('SELECT 1 FROM users WHERE id=$1 AND service_account',[id])).rowCount) throw missing();
      const account = await this.users.update(id,changes);
      recordCredentialAudit(account.active ? 'serviceAccountEnabled' : 'serviceAccountDisabled',account.name);
      return account;
    });
  }
  @ApiResponse(issuedApiTokenSchema)
  @Post(':accountId/tokens') @UnscopedParams('accountId') @Header('Cache-Control','no-store')
  issue(@Param('accountId') id: string, @ApiBody(createApiTokenSchema) input: unknown, @Req() req: ActorRequest) {
    return this.tokens.create(id,input,req.actor,true);
  }
}

@Module({imports:[UsersModule],providers:[ApiTokens, TokenRetention],controllers:[PersonalTokensController, AdminTokensController, ServiceAccountsController]})
export class TokensModule {}
export { TokensModule as featureModule };
