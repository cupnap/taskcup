import {registeredPerson} from '../../core/selectable-people';
import {Controller,Delete,Get,HttpCode,Inject,Post,Put,Req} from '@nestjs/common';
import {randomBytes,randomUUID} from 'node:crypto';
import {DomainDns} from './dns';
import {z} from 'zod';
import type {PoolClient} from 'pg';
import {idSchema,pageResultSchema} from '@taskcup/shared';
import {AccessService,ApiError,Database,parse,Require,UnscopedParams,type ActorRequest,type Transaction} from '../../core';
import {ApiBody,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {queryPage} from '../../core/pagination';
import {SecretStore} from '../secrets';
import {accountPage,domainPage,providerPage,domainName,domainOutput,domainSettings,managedAccount,policyInput,policySchema,providerInput,providerOutput} from './schemas';

import {withdrawMappings} from './mappings';
import {validateSamlMaterial} from './saml-config';
import {organizationFilters} from './social';

const missing = () => new ApiError(404,'NOT_FOUND','Resource not found');
const conflict = () => new ApiError(409,'CONFLICT','Configuration conflicts with an existing resource');
const providerView = `SELECT p.id,name,protocol,config,jit,enabled,domain_only AS "domainOnly",
  EXISTS(SELECT FROM integration_secrets WHERE namespace='sso' AND reference=p.id::text) AS "secretConfigured",
  coalesce((SELECT jsonb_agg(jsonb_build_object('attribute',attribute,'groupId',group_id) ORDER BY attribute,group_id)
    FROM sso_group_maps WHERE provider_id=p.id),'[]'::jsonb) AS mappings FROM sso_providers p`;
const domainView = `SELECT id,name,challenge,verification_expires_at AS "verificationExpiresAt",verified_at IS NOT NULL AS verified,approved,claimed,provider_id AS "providerId" FROM sso_domains`;
const policyView = `SELECT signup,restrict_invites AS "restrictInvites",block_personal_tokens AS "blockPersonalTokens",
  ARRAY(SELECT provider_id FROM sso_policy_providers ORDER BY provider_id) AS "allowedProviderIds",
  ARRAY(SELECT group_id FROM sso_required_groups ORDER BY group_id) AS "requireSsoGroupIds" FROM sso_policy`;
const newDomain = z.object({name:domainName,approved:z.boolean().default(false)}).strict();
const changed = (tx:Transaction, kind:'provider'|'domain'|'policy',id?:string) =>
  tx.publish({type:'sso.configuration.changed',payload:{kind,id}});

async function requireEnabledProvider(client:PoolClient,status:number) {
  const {rowCount} = await client.query(`SELECT WHERE NOT policy_has_sso_provider()`);
  if (rowCount) throw new ApiError(status,'SSO_POLICY_PROVIDER_REQUIRED','Select at least one enabled identity provider');
}

@Controller('admin/sso')
@Require('sso.manage')
export class SsoAdminController {
  constructor(@Inject(Database) private readonly db:Database,@Inject(SecretStore) private readonly secrets:SecretStore,
    @Inject(DomainDns) private readonly dns:DomainDns,@Inject(AccessService) private readonly access:AccessService) {}

  @Get('providers') @ApiResponse(pageResultSchema(providerOutput))
  providers(@ApiQuery(providerPage) input:unknown) {
    return this.directory(providerView,parse(providerPage,input),"name||' '||protocol");
  }

  private directory(view:string, page:{q?:string;order:string;direction:'asc'|'desc';limit:number;cursor?:string}, search:string) {
    const sql = 'SELECT * FROM ('+view+') directory'+(page.q?' WHERE strpos(lower('+search+'),lower($1))>0':'');
    return queryPage<Record<string,unknown>>(this.db,{sql,values:page.q?[page.q]:[]},page,{
      keys:[{column:page.order,direction:page.direction}],id:{column:'id',direction:page.direction},
    });
  }

  @Post('providers') @ApiResponse(providerOutput)
  createProvider(@ApiBody(providerInput) body:unknown) { return this.saveProvider(undefined,body); }

  @Put('providers/:id') @UnscopedParams('id') @ApiResponse(providerOutput)
  updateProvider(@ApiParam('id',idSchema) id:string,@ApiBody(providerInput) body:unknown) {
    return this.saveProvider(parse(idSchema,id),body);
  }

  private saveProvider(existing:string|undefined,body:unknown) {
    const data = parse(providerInput,body);
    const id = existing ?? randomUUID();
    return this.db.transaction(async tx=>{
      const {client} = tx;
      const ref = {namespace:'sso',reference:id};
      let organizationChanged = false;
      let wasEnabled = false;
      if (existing) {
        const {rows:[old]} = await client.query('SELECT protocol,config,enabled FROM sso_providers WHERE id=$1 FOR UPDATE',[id]);
        if (!old) throw missing();
        wasEnabled = old.enabled;
        if (old.protocol !== data.protocol || (data.protocol === 'saml' ? old.config.entityId !== data.config.entityId :
          old.config.issuer !== data.config.issuer || old.config.clientId !== data.config.clientId)) throw conflict();
        if (data.protocol==='oidc') {
          const config = data.config;
          organizationChanged = organizationFilters.some(([key])=>JSON.stringify([...(old.config[key] ?? [])].sort()) !==
            JSON.stringify([...(config[key] ?? [])].sort()));
        }
      }
      await this.access.lockPermissionChanges(client);
      if (existing) {
        if (data.domainOnly === false && (await client.query('SELECT 1 FROM sso_domains WHERE provider_id=$1 LIMIT 1',[id])).rowCount)
          throw new ApiError(409,'SSO_DOMAIN_ASSIGNED','Remove domain assignments before allowing other domains');
        await withdrawMappings(tx,this.access,id,data.enabled ? data.mappings : []);
        if (!data.enabled || organizationChanged) {
          await client.query('DELETE FROM sessions WHERE sso_provider_id=$1',[id]);
          await client.query('DELETE FROM mfa_factor_challenges WHERE sso_provider_id=$1',[id]);
        }
        await client.query('UPDATE sso_providers SET name=$2,config=$3,jit=$4,enabled=$5,domain_only=coalesce($6,domain_only),revision=revision+1 WHERE id=$1',
          [id,data.name,data.config,data.jit,data.enabled,data.domainOnly]);
        if (wasEnabled && !data.enabled && (await client.query('SELECT FROM sso_policy_providers WHERE provider_id=$1',[id])).rowCount)
          await requireEnabledProvider(client,409);
      } else {
        await client.query('INSERT INTO sso_providers(id,name,protocol,config,jit,enabled,domain_only) VALUES($1,$2,$3,$4,$5,$6,$7)',
          [id,data.name,data.protocol,data.config,data.jit,data.enabled,data.domainOnly ?? false]);
      }
      if (data.protocol === 'saml') validateSamlMaterial(data.config,data.secret ?? await this.secrets.read(client,ref));
      if (data.secret) await this.secrets.put(client,ref,data.secret);
      const groups = data.mappings.map(m=>m.groupId);
      const valid = await client.query('SELECT id FROM permission_groups WHERE id=ANY($1::uuid[]) ORDER BY id FOR KEY SHARE',[groups]);
      if (valid.rowCount !== groups.length) throw new ApiError(400,'INVALID_INPUT','Unknown or duplicate group mapping');
      await client.query('DELETE FROM sso_group_maps WHERE provider_id=$1',[id]);
      for (const m of data.mappings) {
        if (!(await client.query(`INSERT INTO sso_group_maps(provider_id,attribute,group_id)
          SELECT $1,$2,$3 WHERE NOT EXISTS(SELECT FROM directory_sync_groups WHERE group_id=$3) ON CONFLICT DO NOTHING`,
          [id,m.attribute,m.groupId])).rowCount) throw conflict();
      }
      changed(tx,'provider',id);
      return (await client.query(providerView+' WHERE p.id=$1',[id])).rows[0];
    });
  }

  @Delete('providers/:id') @UnscopedParams('id') @HttpCode(204)
  async deleteProvider(@ApiParam('id',idSchema) input:string) {
    const id = parse(idSchema,input);
    await this.db.transaction(async tx=>{
      const {client} = tx;
      const found = await client.query('SELECT id FROM sso_providers WHERE id=$1 FOR UPDATE',[id]);
      if (!found.rowCount) throw missing();
      await this.access.lockPermissionChanges(client);
      const selected = await client.query(`SELECT FROM sso_policy_providers a JOIN sso_providers p ON p.id=a.provider_id
        WHERE p.id=$1 AND p.enabled`,[id]);
      await withdrawMappings(tx,this.access,id,[]);
      await client.query('DELETE FROM sso_providers WHERE id=$1',[id]);
      if (selected.rowCount) await requireEnabledProvider(client,409);
      await this.secrets.remove(client,{namespace:'sso',reference:id});
      changed(tx,'provider',id);
    });
  }

  @Get('domains') @ApiResponse(pageResultSchema(domainOutput))
  domains(@ApiQuery(domainPage) query:unknown) {
    return this.directory(domainView,parse(domainPage,query),'name');
  }

  @Post('domains') @ApiResponse(domainOutput)
  addDomain(@ApiBody(newDomain) input:unknown) {
    const {name,approved} = parse(newDomain,input);
    return this.db.transaction(async tx=>{
      const {rows:[domain]} = await tx.client.query<{id:string}>(
        'INSERT INTO sso_domains(name,challenge,approved) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id',
        [name,'taskcup-domain-verification='+randomBytes(32).toString('base64url'),approved]);
      if (!domain) throw conflict();
      changed(tx,'domain',domain.id);
      return (await tx.client.query(domainView+' WHERE id=$1',[domain.id])).rows[0];
    });
  }

  @Post('domains/:id/verify') @UnscopedParams('id') @HttpCode(200) @ApiResponse(domainOutput)
  async verify(@ApiParam('id',idSchema) input:string) {
    const id = parse(idSchema,input);
    const {rows:[domain]} = await this.db.pool.query<{name:string;challenge:string}>('SELECT name,challenge FROM sso_domains WHERE id=$1',[id]);
    if (!domain) throw missing();
    const result = await this.dns.check(domain.name,domain.challenge);
    if (result==='unavailable') throw new ApiError(503,'SSO_DNS_UNAVAILABLE','DNS verification is temporarily unavailable');
    if (result==='missing')
      throw new ApiError(409,'SSO_DNS_MISMATCH','The DNS verification record could not be confirmed');
    return this.db.transaction(async tx=>{
      if (!(await tx.client.query(`UPDATE sso_domains SET verified_at=now(),
        verification_expires_at=NULL,check_lease=NULL,check_due_at=statement_timestamp()+interval '1 day'
        WHERE id=$1 AND challenge=$2`,[id,domain.challenge])).rowCount) throw missing();
      changed(tx,'domain',id);
      return (await tx.client.query(domainView+' WHERE id=$1',[id])).rows[0];
    });
  }

  @Put('domains/:id') @UnscopedParams('id') @ApiResponse(domainOutput)
  saveDomain(@ApiParam('id',idSchema) input:string,@ApiBody(domainSettings) body:unknown) {
    const id = parse(idSchema,input);
    const {approved,providerId,claimed} = parse(domainSettings,body);
    return this.db.transaction(async tx=>{
      const {client} = tx;
      if (providerId && !(await client.query('SELECT 1 FROM sso_providers WHERE id=$1 FOR KEY SHARE',[providerId])).rowCount) throw missing();
      const {rows:[domain]} = await client.query('SELECT verified_at FROM sso_domains WHERE id=$1 FOR UPDATE',[id]);
      if (!domain) throw missing();
      if (!domain.verified_at && (claimed || providerId)) throw new ApiError(409,'SSO_DOMAIN_UNVERIFIED','Verify this domain first');
      if (providerId && !claimed) throw new ApiError(400,'INVALID_INPUT','Claim the domain to assign an identity provider');
      await client.query('UPDATE sso_domains SET approved=$2,provider_id=$3,claimed=$4 WHERE id=$1',[id,approved,providerId,claimed]);
      changed(tx,'domain',id);
      return (await client.query(domainView+' WHERE id=$1',[id])).rows[0];
    });
  }

  @Delete('domains/:id') @UnscopedParams('id') @HttpCode(204)
  deleteDomain(@ApiParam('id',idSchema) input:string) {
    const id = parse(idSchema,input);
    return this.db.transaction(async tx=>{
      if (!(await tx.client.query('DELETE FROM sso_domains WHERE id=$1',[id])).rowCount) throw missing();
      changed(tx,'domain',id);
    });
  }

  @Get('accounts') @ApiResponse(pageResultSchema(managedAccount))
  accounts(@ApiQuery(accountPage) input:unknown) {
    return this.directory(`SELECT u.id,u.name,u.email,d.name AS domain FROM users u JOIN sso_domains d
      ON d.name=split_part(u.email,'@',2) AND d.verified_at IS NOT NULL AND d.claimed
      WHERE NOT u.service_account AND ${registeredPerson('u')}`,
    parse(accountPage,input),"name||' '||email");
  }

  @Get('policy') @ApiResponse(policySchema)
  async policy() { return (await this.db.pool.query(policyView)).rows[0]; }

  @Put('policy') @ApiResponse(policySchema)
  updatePolicy(@Req() req:ActorRequest,@ApiBody(policyInput) input:unknown) {
    const {signup,restrictInvites,requireSsoGroupIds,allowedProviderIds,blockPersonalTokens} = parse(policyInput,input);
    return this.db.transaction(async tx=>{
      const {client} = tx;
      if (allowedProviderIds) {
        const providers = await client.query('SELECT id FROM sso_providers WHERE id=ANY($1::uuid[]) ORDER BY id FOR KEY SHARE',[allowedProviderIds]);
        if (providers.rowCount!==allowedProviderIds.length) throw new ApiError(400,'INVALID_INPUT','Unknown or duplicate identity provider');
      }
      await this.access.lockPermissionChanges(client);
      await client.query('UPDATE sso_policy SET signup=$1,restrict_invites=$2,block_personal_tokens=coalesce($3,block_personal_tokens)',
        [signup,restrictInvites,blockPersonalTokens ?? null]);
      if (allowedProviderIds) {
        await client.query('DELETE FROM sso_policy_providers');
        await client.query('INSERT INTO sso_policy_providers SELECT unnest($1::uuid[])',[allowedProviderIds]);
      }
      const valid = await tx.client.query('SELECT id FROM permission_groups WHERE id=ANY($1::uuid[]) ORDER BY id FOR KEY SHARE',[requireSsoGroupIds]);
      if (valid.rowCount !== requireSsoGroupIds.length) throw new ApiError(400,'INVALID_INPUT','Unknown or duplicate group');
      await tx.client.query('DELETE FROM sso_required_groups');
      await tx.client.query('INSERT INTO sso_required_groups SELECT unnest($1::uuid[])',[requireSsoGroupIds]);
      await requireEnabledProvider(client,400);
      const {rowCount:lockout} = await client.query(`
        SELECT FROM users u WHERE u.id=$1 AND sso_required(u.id) AND NOT EXISTS (
          SELECT FROM sessions s JOIN sso_identities i ON i.provider_id=s.sso_provider_id AND i.user_id=s.user_id
          WHERE s.user_id=u.id AND account_session_live(s) AND sso_provider_allowed(s.sso_provider_id,u.email,u.id)
        )`,[req.actor.id]);
      if (lockout) throw new ApiError(409,'SSO_POLICY_ADMIN_LOCKOUT','Sign in through one of the selected identity providers before requiring SSO for your group');
      changed(tx,'policy');
      return (await tx.client.query(policyView)).rows[0];
    });
  }
}
