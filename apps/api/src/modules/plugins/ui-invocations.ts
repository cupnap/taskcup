import {Controller,HttpCode,Inject,Post,Req} from '@nestjs/common';
import {z} from 'zod';
import {offsetDateTimeCheck,idSchema,pluginKeySchema,pluginUiDataSchema,pluginUiInvocationSchema,type PluginUiInput} from '@taskcup/shared';
import {AccessService,ApiError,Database,notFound,parse,Require,UnscopedParams,type ActorRequest} from '../../core';
import {ApiBody,ApiParam,ApiResponse} from '../../core/api-schema';
import {siteOutbound} from '../../core/outbound';
import {invocablePluginActions,pluginActionActor,visiblePluginModules,type ModuleRow} from '../../core/plugin-context';
import {pluginSigningKey} from '../../core/plugin-signing';
import {webhookSignature} from '../webhooks';
import {pluginServiceOrigin} from './origin';
import {PluginService,signingRef} from './service';

const invalid=()=>new ApiError(400,'INVALID_INPUT','Values must match the declared app form');
const unavailable=()=>new ApiError(424,'PLUGIN_UI_UNAVAILABLE','The app could not handle the request');
const maxResponse=64 * 1024;
const maxRequest=16 * 1024;
const date=z.string().date().refine(value=>!value.startsWith('0000'));
const datetime=z.string().check(offsetDateTimeCheck).refine(value=>date.safeParse(value.slice(0,10)).success);

function validInput(input:PluginUiInput,value:unknown) {
  if (value==null || value==='') return !input.required;
  switch (input.kind) {
    case 'number': return typeof value==='number';
    case 'checkbox': return typeof value==='boolean' && (!input.required || value);
    case 'select': return input.options?.some(option=>option.value===value)??false;
    case 'date': return date.safeParse(value).success;
    case 'datetime': return datetime.safeParse(value).success;
    default: return typeof value==='string' && (!input.required || !!value.trim());
  }
}

@Controller('plugins/ui')
@Require('plugins.view')
export class PluginUiInvocations {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService,
    @Inject(PluginService) private readonly plugins:PluginService) {}

  @Post(':installation/:moduleKey') @UnscopedParams('installation','moduleKey') @HttpCode(200) @ApiResponse(pluginUiDataSchema)
  async invoke(@Req() req:ActorRequest,@ApiParam('installation',idSchema) rawInstallation:string,
    @ApiParam('moduleKey',pluginKeySchema) rawKey:string,@ApiBody(pluginUiInvocationSchema) raw:unknown) {
    const installationId=parse(idSchema,rawInstallation).toLowerCase();
    const moduleKey=parse(pluginKeySchema,rawKey);
    const input=parse(pluginUiInvocationSchema,raw);
    const {context,version,kind}=input;
    const source=await visiblePluginModules(this.db,this.access,req.actor,context);
    const n=source.values.length;
    const {rows:[row]}=await this.db.pool.query<ModuleRow>(
      `SELECT * FROM (${source.sql}) x WHERE x."installationId"=$${n+1} AND x.key=$${n+2}
       AND x.manifest->>'version'=$${n+3} AND x.module ? 'ui'`,[...source.values,installationId,moduleKey,version]);
    if (row?.manifest.kind!=='remote') throw notFound();
    const appActor=await this.access.pluginServiceActor(installationId);
    const scope={projectId:context.projectId,issueId:context.issueId};
    if (!appActor || context.issueId && !await this.access.can(appActor,'issue.view',scope,undefined,'read')) throw notFound();
    const secret=await this.plugins.secrets.read(this.db.pool,signingRef(installationId));
    if (!secret) throw notFound();
    let path=row.module.uiData;
    if (kind==='action') {
      const invocable=await invocablePluginActions(this.db,this.access,req.actor,context,[installationId]);
      if (!invocable.has(installationId)) throw new ApiError(403,'FORBIDDEN','Permission denied');
      const declaration=row.module.ui?.find(node=>(node.kind==='button' || node.kind==='form') && node.action===input.action);
      if (!declaration || !Object.hasOwn(row.module.uiActions??{},input.action)) throw notFound();
      const inputs=declaration.kind==='form'?declaration.inputs:[];
      if (Object.keys(input.values).some(key=>!inputs.some(field=>field.key===key)) ||
        inputs.some(field=>!validInput(field,input.values[field.key]))) throw invalid();
      path=row.module.uiActions?.[input.action];
    }
    if (!path) throw notFound();
    const current=await this.db.pool.query(`SELECT 1 FROM plugin_installations WHERE id=$1 AND enabled
      AND error_code IS NULL AND manifest->>'version'=$2`,[installationId,version]);
    if (!current.rowCount) throw notFound();
    const body=JSON.stringify({kind,installationId,moduleKey,version,
      ...(kind==='action' ? {context:{...context,...pluginActionActor(req.actor,context)},action:input.action,values:input.values}
        : {context})});
    if (Buffer.byteLength(body)>maxRequest) throw invalid();
    const signature=webhookSignature(body,Math.floor(Date.now()/1000),[pluginSigningKey(secret,'ui')]);
    try {
      const upstream=await siteOutbound(this.db.pool).request(new URL(path,pluginServiceOrigin(row.manifest.baseUrl)).href,{
        method:'POST',body,headers:{'content-type':'application/json','x-taskcup-signature':signature},
        captureBytes:maxResponse+1,signal:AbortSignal.timeout(1500),
      });
      if (kind==='action' && upstream.status===204) return pluginUiDataSchema.parse({});
      if (upstream.status!==200 || upstream.body.length>maxResponse) throw unavailable();
      return pluginUiDataSchema.parse(JSON.parse(upstream.body.toString('utf8')) as unknown);
    } catch {throw unavailable();}
  }
}
