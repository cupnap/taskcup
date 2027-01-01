import {Controller,Get,Inject,Injectable,Put} from '@nestjs/common';
import {urlCheck,mcpConnectionSchema,mcpSettingsSchema,type McpSettings} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {ApiError,Database,Require,parse} from '../../core';
import {ApiBody,ApiResponse} from '../../core/api-schema';
import {trustsClient,type ClientDestinations} from '../../core/mcp-registration';
import {issuer} from '../../core/oauth-resources';
import {clientReadiness} from './clients';

const settingsInput=mcpSettingsSchema.partial({registrationOrigins:true}).extend({serverUrl:z.string().check(urlCheck).optional()});
const settingsOutput=mcpSettingsSchema.extend({serverUrl:z.string().check(urlCheck)});
const connection=(settings:McpSettings)=>({...settings,serverUrl:issuer()+'/mcp'});
const columns='version,groups,allow_api_tokens AS "allowApiTokens",allowed_domains AS "allowedDomains",registration_origins AS "registrationOrigins"';

// An installation upgraded from an earlier version may still have live grants for
// destinations removed before the upgrade. Restoring trust requires fresh consent too.
async function withdrawUntrusted(client:PoolClient,previous:McpSettings,next:McpSettings) {
  type Registered=ClientDestinations & {id:string};
  let after:string|null=null;
  for(;;){
    const batch:Registered[]=(await client.query<Registered>(`SELECT c.id,c.redirect_uris,c.client_uri,c.metadata_url
      FROM oauth_clients c WHERE c.owner_id IS NULL AND NOT c.approved AND ($1::uuid IS NULL OR c.id>$1)
      AND EXISTS (SELECT FROM oauth_grants g WHERE g.client_id=c.id AND g.revoked_at IS NULL)
      ORDER BY c.id LIMIT 256 FOR SHARE OF c`,[after])).rows;
    const withdrawn=batch.filter(c=>!trustsClient(c,previous) || !trustsClient(c,next)).map(c=>c.id);
    if(withdrawn.length) await client.query(`UPDATE oauth_grants SET revoked_at=statement_timestamp()
      WHERE client_id=ANY($1::uuid[]) AND revoked_at IS NULL`,[withdrawn]);
    if(batch.length<256) return;
    after=batch[batch.length-1]!.id;
  }
}

@Injectable()
export class McpSettingsService {
  constructor(@Inject(Database) private readonly db:Database){}
  async read(locked?:PoolClient):Promise<McpSettings>{
    return (await (locked??this.db.pool).query<McpSettings>('SELECT '+columns+' FROM mcp_settings WHERE singleton'+(locked?' FOR SHARE':''))).rows[0]!;
  }
  save(settings:z.infer<typeof settingsInput>){
    return this.db.transaction(async ({client,publish})=>{
      const {rows:[previous]}=await client.query<McpSettings>('SELECT '+columns+
        ' FROM mcp_settings WHERE singleton AND version=$1 FOR UPDATE',[settings.version]);
      if (!previous) throw new ApiError(409,'CONFLICT','MCP settings have changed');
      const {rows:[row]}=await client.query<McpSettings>(`UPDATE mcp_settings SET groups=$1,allow_api_tokens=$2,
        allowed_domains=$3,registration_origins=$4,version=version+1 WHERE singleton RETURNING `+columns,
        [settings.groups,settings.allowApiTokens,settings.allowedDomains,settings.registrationOrigins??previous.registrationOrigins]);
      await withdrawUntrusted(client,previous,row!);
      publish({type:'mcp.settings.changed',payload:{version:row!.version}});
      return row!;
    });
  }
}

@Controller('admin/mcp')
@Require('mcp.manage')
export class McpAdminController {
  constructor(@Inject(McpSettingsService) private readonly settings:McpSettingsService){}
  @Get() @ApiResponse(settingsOutput)
  async read(){return connection(await this.settings.read());}
  @Put() @ApiResponse(settingsOutput)
  async save(@ApiBody(settingsInput) body:unknown){return connection(await this.settings.save(parse(settingsInput,body)));}
}

@Controller('profile/mcp')
@Require('mcp.connect')
export class McpConnectionController {
  constructor(@Inject(McpSettingsService) private readonly settings:McpSettingsService){}
  @Get() @ApiResponse(mcpConnectionSchema)
  async read(){
    const settings=await this.settings.read();
    return {serverUrl:connection(settings).serverUrl,clients:clientReadiness(settings)};
  }
}
