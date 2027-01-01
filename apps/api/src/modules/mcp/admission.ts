import {Inject,Injectable,Logger,type NestMiddleware} from '@nestjs/common';
import type {Actor,McpSettings} from '@taskcup/shared';
import type {NextFunction,Request,Response} from 'express';
import type {PoolClient} from 'pg';
import {setTimeout as delay} from 'node:timers/promises';
import {AccessService,ApiError,Database,errorDiagnostics,type ActorRequest} from '../../core';
import {issuer,mcpResource} from '../../core/oauth-resources';
import {trustsClient,type ClientDestinations} from '../../core/mcp-registration';
import {clientAddress} from '../../core/client-address';
import {networkAllowed} from '../../core/data-policy';
import {Retention} from '../../core/retention';
import {positiveSetting} from '../../core/token-admission';
import {McpSettingsService} from './settings';

export {restrictMcpActor as policyActor} from '../../core/data-policy';

type Connection=Pick<PoolClient,'query'>;
function validOrigin(origin:string,settings:McpSettings){
  if(origin===issuer()) return true;
  if(!URL.canParse(origin)) return false;
  const url=new URL(origin);
  if(url.protocol!=='https:' || url.origin!==origin) return false;
  return settings.allowedDomains.length?settings.allowedDomains.includes(url.hostname):settings.registrationOrigins.includes(origin);
}

@Injectable()
export class McpOrigin implements NestMiddleware {
  constructor(@Inject(McpSettingsService) private readonly settings:McpSettingsService){}
  async use(req:Request,res:Response,next:NextFunction){
    res.setHeader('Cache-Control','no-store');
    const origin=req.get('Origin');
    const settings=await this.settings.read();
    const scopes=['read'];
    if(settings.groups.some(g=>g==='write' || g==='delete')) scopes.push('write');
    if(settings.groups.includes('manage')) scopes.push('project:admin');
    scopes.push('offline_access');
    res.locals.mcpChallenge='Bearer resource_metadata="'+issuer()+'/.well-known/oauth-protected-resource/mcp", scope="'+scopes.join(' ')+'"';
    res.vary('Origin');
    if(origin!==undefined){
      if(!validOrigin(origin,settings)){
        res.status(403).json({error:{code:'FORBIDDEN',message:'Client origin is not allowed'}});
        return;
      }
      res.set({'Access-Control-Allow-Origin':origin,'Access-Control-Expose-Headers':'WWW-Authenticate, Mcp-Session-Id, MCP-Protocol-Version, Retry-After'});
      if(req.method==='OPTIONS'){
        res.set({'Access-Control-Allow-Methods':'POST, GET, DELETE','Access-Control-Allow-Headers':
          'Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id, Mcp-Method, Mcp-Name, Last-Event-ID'});
        res.status(204).end();
        return;
      }
    }
    next();
  }
}
export async function checkClient(conn:Connection,actor:Actor,settings:McpSettings,origin?:string){
  if(origin!==undefined && !validOrigin(origin,settings)) throw new ApiError(403,'FORBIDDEN','Client origin is not allowed');
  const token=actor.token;
  if (!token || token.pluginInstallationId || (!token.oauthClientId && (!settings.allowApiTokens || settings.allowedDomains.length)))
    throw new ApiError(403,'FORBIDDEN','MCP credential is not allowed');
  if(token.oauthClientId){
    const {rows:[client]}=await conn.query<ClientDestinations & {owner_id:string|null;domains:string[]}>(
      'SELECT owner_id,domains,redirect_uris,client_uri,metadata_url FROM oauth_clients WHERE id=$1',[token.oauthClientId]);
    if(!client || (client.owner_id===null && !trustsClient(client,settings)) ||
      (settings.allowedDomains.length && (!client.domains.length || !client.domains.every(domain=>settings.allowedDomains.includes(domain)))))
      throw new ApiError(403,'FORBIDDEN','MCP client is not allowed');
  }
}

class BudgetExhausted extends Error {
  constructor(readonly milliseconds:number){super('MCP budget exhausted');}
}
@Injectable()
export class McpAdmission extends Retention {
  private readonly limit=positiveSetting('MCP_RATE_LIMIT',240);
  private readonly window=positiveSetting('MCP_RATE_WINDOW_MS',60000);
  private readonly wait=positiveSetting('MCP_RATE_WAIT_MS',1000);
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService,
    @Inject(McpSettingsService) private readonly settings:McpSettingsService){super();}
  async admit(req:ActorRequest) {
    const token=req.actor.token!;
    const clientKey='client/'+(token.oauthClientId??token.id);
    const keys=['user/'+req.actor.id,clientKey+'/user/'+req.actor.id];
    if(token.oauthClientId) keys.push(clientKey);
    const deadline=performance.now()+this.wait;
    let waited=false;
    for(;;){
      try{
        if(waited) await this.refresh(req);
        return await this.db.transaction(async ({client})=>{
          const settings=await this.settings.read(client);
          await checkClient(client,req.actor,settings,req.get('Origin'));
          const {rows}=await client.query<{subject:string;spent:number;remaining:number}>(`INSERT INTO mcp_budgets AS b(subject,spent,reset_at)
            SELECT subject,1,statement_timestamp()+$2*interval '1 millisecond' FROM unnest($1::text[]) subject ORDER BY subject
            ON CONFLICT(subject) DO UPDATE SET spent=CASE WHEN b.reset_at<=statement_timestamp() THEN 1 ELSE b.spent+1 END,
              reset_at=CASE WHEN b.reset_at<=statement_timestamp() THEN excluded.reset_at ELSE b.reset_at END
            RETURNING subject,spent,ceil(extract(epoch FROM reset_at-statement_timestamp())*1000)::int AS remaining`,[keys,this.window]);
          const exhausted=rows.filter(row=>row.spent>(row.subject===clientKey?10:1)*this.limit);
          if(exhausted.length) throw new BudgetExhausted(Math.max(...exhausted.map(row=>row.remaining)));
          return settings;
        });
      }catch(error){
        if(!(error instanceof BudgetExhausted)) throw error;
        const left=deadline-performance.now();
        if(left<=0){
          req.res?.setHeader('Retry-After',String(Math.max(1,Math.ceil(error.milliseconds/1000))));
          throw new ApiError(429,'RATE_LIMITED','MCP request budget exhausted');
        }
        waited=true;
        await delay(Math.max(1,Math.min(left,error.milliseconds)));
      }
    }
  }
  // Hold a slot only while its request is in flight. Expiry also recovers readers
  // abandoned by a replica crash; the body reader has a shorter absolute deadline.
  async reserveUpload(req:ActorRequest){
    const deadline=performance.now()+this.wait;
    let waited=false;
    for(;;){
      const {rows:[lease]}=await this.db.pool.query<{id:string}>(`INSERT INTO mcp_upload_readers AS r(owner_id,slot,expires_at)
        SELECT $1,s,statement_timestamp()+interval '2 minutes' FROM generate_series(1,2) s
        WHERE NOT EXISTS(SELECT FROM mcp_upload_readers WHERE owner_id=$1 AND slot=s AND expires_at>statement_timestamp())
        ORDER BY s LIMIT 1
        ON CONFLICT(owner_id,slot) DO UPDATE SET id=excluded.id,expires_at=excluded.expires_at
          WHERE r.expires_at<=statement_timestamp()
        RETURNING id`,[req.actor.id]);
      if(lease) return {id:lease.id,waited};
      const left=deadline-performance.now();
      if(left<=0){
        req.res?.setHeader('Retry-After','1');
        throw new ApiError(429,'RATE_LIMITED','Attachment readers are busy');
      }
      if(req.destroyed) throw new ApiError(400,'INVALID_INPUT','Request closed');
      waited=true;
      await delay(Math.min(50,left));
    }
  }
  async releaseUpload(id:string){
    try{
      await this.db.pool.query('DELETE FROM mcp_upload_readers WHERE id=$1',[id]);
    }catch(error){
      // A failed release expires automatically, including if this replica stops.
      Logger.error({operation:'releaseUpload',...errorDiagnostics(error)},'MCP');
    }
  }
  async refresh(req:ActorRequest){
    if(!await networkAllowed(this.db.pool,req)) throw new ApiError(403,'FORBIDDEN','Network access denied');
    const current=await this.access.authenticateBearer(req.get('Authorization')!,await clientAddress(req),mcpResource());
    if(!current || current.token?.id!==req.actor.token?.id){
      req.res?.setHeader('WWW-Authenticate',req.res.locals.mcpChallenge);
      throw new ApiError(401,'UNAUTHENTICATED','Sign in required');
    }
    req.actor=current;
  }
  async purge(){
    const counts:number[]=[];
    for(const [table,column,key] of [['mcp_sessions','expires_at','id'],['mcp_budgets','reset_at','subject'],['mcp_upload_readers','expires_at','id']]){
      const result=await this.db.pool.query(`WITH expired AS (SELECT ${key} FROM ${table} WHERE ${column}<now()
        ORDER BY ${column} LIMIT 1000 FOR UPDATE SKIP LOCKED) DELETE FROM ${table} USING expired WHERE ${table}.${key}=expired.${key}`);
      counts.push(result.rowCount??0);
    }
    return Math.max(...counts);
  }
}
