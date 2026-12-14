import {Controller,Delete,Get,Header,HttpCode,Inject,Injectable,Put,Req} from '@nestjs/common';
import type {PoolClient} from 'pg';
import {
  pageResultSchema,pageSchema,pluginQueryBodyBytes,pluginQueryFunctionKeySchema,pluginQueryPrecomputationDeleteSchema,
  pluginQueryPrecomputationEntrySchema,pluginQueryPrecomputationSchema,tokenAllows,
  type Actor,
} from '@taskcup/shared';
import {AccessService,ApiError,Database,notFound,parse,Require,UnscopedParams,type ActorRequest} from '../../core';
import {ApiBody,ApiAuthenticatedDocumentBody,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {auditContext} from '../../core/audit';
import {queryPage} from '../../core/pagination';
import {Retention} from '../../core/retention';
import {selectablePerson} from '../../core/selectable-people';
import {activePluginQueryRevision,pluginQueryIdentity,writePluginQueryResult} from './plugin-query-cache';

const changed=()=>new ApiError(409,'PLUGIN_QUERY_CHANGED','The app query result has changed');
type AppFunction={id:string;version:string;key:string;arity:number;projects:string[]|null;precomputedOnly?:boolean};
type Declaration={arguments:string[];precomputedOnly?:boolean};

@Controller('plugins/query-functions')
export class PluginPrecomputations {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService) {}

  @Get(':functionKey/precomputation') @UnscopedParams('functionKey') @Require('query.plugin.read')
  @ApiResponse(pageResultSchema(pluginQueryPrecomputationEntrySchema)) @Header('Cache-Control','private, no-store')
  list(@Req() req:ActorRequest,@ApiParam('functionKey',pluginQueryFunctionKeySchema) key:string,@ApiQuery(pageSchema) query:unknown) {
    const functionKey=parse(pluginQueryFunctionKeySchema,key);
    const page=parse(pageSchema,query);
    return this.withApp(req.actor,functionKey,false,(client,app)=>queryPage(this.db,{
      sql:`SELECT encode(argument_hash,'hex') AS id,arguments,revision,expires_at AS "expiresAt"
        FROM plugin_query_precomputations WHERE installation_id=$1 AND manifest_version=$2 AND function_key=$3
        AND expires_at>statement_timestamp()`,values:[app.id,app.version,app.key],
    },page,{keys:[{column:'expiresAt',direction:'desc'}],id:{column:'id'}},client));
  }

  @Put(':functionKey/precomputation') @UnscopedParams('functionKey') @Require('query.plugin.write') @HttpCode(204)
  put(@Req() req:ActorRequest,@ApiParam('functionKey',pluginQueryFunctionKeySchema) key:string,
    @ApiAuthenticatedDocumentBody(pluginQueryPrecomputationSchema,pluginQueryBodyBytes) body:unknown) {
    const functionKey=parse(pluginQueryFunctionKeySchema,key);
    const input=parse(pluginQueryPrecomputationSchema,body);
    return this.withApp(req.actor,functionKey,true,(client,app)=>{
      const limitExceeded='limitExceeded' in input;
      if (limitExceeded && !app.precomputedOnly)
        throw new ApiError(400,'INVALID_INPUT','Only a precomputed function can publish a result limit');
      return this.store(client,app,req.actor,input.arguments,input.issueIds??[],limitExceeded,input.expectedRevision);
    });
  }

  @Delete(':functionKey/precomputation') @UnscopedParams('functionKey') @Require('query.plugin.write') @HttpCode(204)
  remove(@Req() req:ActorRequest,@ApiParam('functionKey',pluginQueryFunctionKeySchema) key:string,
    @ApiBody(pluginQueryPrecomputationDeleteSchema) raw:unknown) {
    const functionKey=parse(pluginQueryFunctionKeySchema,key);
    const {arguments:args,expectedRevision}=parse(pluginQueryPrecomputationDeleteSchema,raw);
    return this.withApp(req.actor,functionKey,true,async(client,app)=>{
      const identity=this.recordIdentity(app,args);
      const revision=await activePluginQueryRevision(client,identity);
      if (revision===undefined) throw notFound();
      if (revision!==expectedRevision) throw changed();
      await client.query(`DELETE FROM plugin_query_precomputations
        WHERE installation_id=$1 AND manifest_version=$2 AND function_key=$3 AND argument_hash=$4`,identity);
    });
  }

  private withApp<T>(actor:Actor,key:string,write:boolean,work:(client:PoolClient,app:AppFunction)=>Promise<T>) {
    const token=actor.token;
    if (!token?.pluginInstallationId || !token.serviceAccount || !tokenAllows(actor,'issue.view'))
      throw new ApiError(403,'FORBIDDEN','An app credential with issue read access is required');
    const installation=token.pluginInstallationId;
    return this.db.transaction(async ({client})=>{
      const {rows:[app]}=await client.query<{version:string;declaration:Declaration|null;projects:string[]|null}>(`
        SELECT p.manifest->>'version' AS version,policy_app_projects(p) AS projects,
          (SELECT item FROM jsonb_array_elements(p.manifest->'queryFunctions') item WHERE item->>'key'=$3) AS declaration
        FROM plugin_installations p JOIN users u ON u.id=p.account_id AND ${selectablePerson('u')}
        JOIN api_tokens t ON t.owner_id=u.id AND t.id=$2 AND t.revoked_at IS NULL AND t.expires_at>statement_timestamp()
        WHERE p.id=$1 AND p.enabled AND p.error_code IS NULL AND jsonb_array_length(p.manifest->'scopes')>0
          AND (p.token_id=t.id OR p.previous_token_id=t.id AND p.previous_token_until>statement_timestamp())
        ${write ? 'FOR NO KEY UPDATE OF p FOR SHARE OF t,u' : 'FOR SHARE OF p,t,u'}`,[installation,token.id,key]);
      if (!app) throw new ApiError(401,'UNAUTHENTICATED','Active app credential required');
      if (!app.declaration) throw notFound();
      const audit=auditContext.getStore();
      if (audit) {
        audit.objectId=installation;
        audit.projectId=app.projects?.length===1 ? app.projects[0]! : null;
      }
      return work(client,{id:installation,key,version:app.version,projects:app.projects,
        arity:app.declaration.arguments.length,precomputedOnly:app.declaration.precomputedOnly});
    });
  }

  private recordIdentity(app:AppFunction,args:string[]) {
    if (app.arity!==args.length) throw new ApiError(400,'INVALID_INPUT','Wrong number of app function arguments');
    return pluginQueryIdentity({...app,installation:app.id,args});
  }

  private async store(client:PoolClient,app:AppFunction,actor:Actor,args:string[],issues:string[],limitExceeded:boolean,expectedRevision?:string) {
    const identity=this.recordIdentity(app,args);
    const revision=await activePluginQueryRevision(client,identity);
    if (revision!==expectedRevision) throw changed();
    const current={...actor,token:{...actor.token!,pluginProjectIds:app.projects}};
    await writePluginQueryResult(client,this.access,current,identity,args,issues,app.precomputedOnly?'drop':'reject',limitExceeded);
  }
}

@Injectable()
export class PluginQueryRetention extends Retention {
  constructor(@Inject(Database) private readonly db:Database) {super();}

  async purge() {
    const {rowCount}=await this.db.pool.query(`
      WITH expired AS (SELECT installation_id,manifest_version,function_key,argument_hash FROM plugin_query_precomputations
        WHERE expires_at<=statement_timestamp() ORDER BY expires_at LIMIT 1000 FOR UPDATE SKIP LOCKED)
      DELETE FROM plugin_query_precomputations p USING expired e
      WHERE (p.installation_id,p.manifest_version,p.function_key,p.argument_hash)=
        (e.installation_id,e.manifest_version,e.function_key,e.argument_hash)`);
    return rowCount;
  }
}
